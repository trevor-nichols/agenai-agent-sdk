import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderOperationResult, AgentProviderSession, MaterializedAgentProviderInstance, ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';
import type { CursorProviderOptions } from '../src/node/index.js';
import { awaitAddress, observeAwaitSites, type WaitSite } from './support/awaitSites.js';
import { holdReads, mcpWorkspace } from './support/mcpFixtures.js';
import { publicLifecycleCensus } from './support/publicLifecycleCensus.js';

const census = publicLifecycleCensus();
const { observer, deregister } = observeAwaitSites(census.waits);
test.after(deregister);
const { createCursorProviderDriver } = await import('../src/node/index.js');
const { collect, definition, fakeKey, open, turn } = await import('./support.js');
const { local } = await import('./support/installed.js');

type Gate = 'auth.status' | 'models.list';
type Instance = MaterializedAgentProviderInstance | ValidatedMaterializedAgentProviderInstance;
type Input = { instance: Instance; session: AgentProviderSession; signal: AbortSignal };
type Case = { readonly gates: readonly Gate[]; readonly read: (input: Input) => unknown };
const cases = new Map<string, Case>([
  ['checkReadiness', { gates: ['auth.status', 'models.list'], read: ({ instance, signal }) => instance.checkReadiness({ signal }) }],
  ['authenticationState.read', { gates: ['auth.status'], read: ({ instance, signal }) => {
    assert(instance.authenticationState);
    return instance.authenticationState.read({ signal });
  } }],
  ['configuration.listConfiguration', { gates: ['models.list'], read: ({ instance, signal }) => {
    assert(instance.configuration);
    return instance.configuration.listConfiguration({ signal });
  } }],
  ['adapter.createSession().configuration.listConfiguration', { gates: ['models.list'], read: ({ session, signal }) => {
    assert.equal(session.configuration.kind, 'selectable');
    return session.configuration.listConfiguration({ signal });
  } }],
]);

const prefix = './node:createCursorProviderDriver().materialize().';
const declarations = census.methods;
const methods = declarations.flatMap(({ path, hasSignal }) => {
  const member = path.slice(prefix.length);
  const entry = path.startsWith(prefix) ? cases.get(member) : undefined;
  return entry && hasSignal ? [{ member, ...entry }] : [];
});
assert.deepEqual(new Set(methods.map(({ member }) => member)), new Set(cases.keys()));

function atRead({ owner }: WaitSite): { member: string; cut: Gate } | undefined {
  if (owner.endsWith('createCursorAuthentication.read') || owner.endsWith('createCursorAuthentication.status') ||
    owner.endsWith('createCursorAuthentication.withReadSignal') || owner.endsWith('checkReadiness.state') ||
    owner.endsWith('createCursorNative.call')) {
    return { member: owner.endsWith('checkReadiness.state') ? 'checkReadiness' : 'authenticationState.read', cut: 'auth.status' };
  }
  if (owner.includes('createCursorConfiguration.loadModels') || owner.includes('createCursorConfiguration.listConfiguration')) {
    return { member: 'configuration.listConfiguration', cut: 'models.list' };
  }
  if (owner.endsWith('checkReadiness.catalog') || owner.endsWith('createInstance.withInstance') ||
    owner.includes('createCursorConfiguration.modelsRequiringSelection')) {
    return { member: 'checkReadiness', cut: 'models.list' };
  }
  return undefined;
}

for (const { member, gates, read } of methods) for (const route of ['driver', 'registry'] as const) {
  const located = census.waits.flatMap(site => {
    const read = atRead(site);
    return read?.member === member ? [{ cut: read.cut, site }] : [];
  });
  const cuts: { cut: 'before' | Gate; site?: WaitSite }[] = [{ cut: 'before' }, ...gates.map(cut => ({ cut })), ...located];
  for (const { cut, site } of cuts) {
    test(`${route} ${member} abort at ${site ? `census ${site.kind} ${site.owner} ${awaitAddress(site)}` : cut}`, { timeout: 8_000 }, async t => {
      const app = await local(t, async () => {});
      const native = await app.sdk();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      const calls: Gate[] = [];
      let observing = false;
      async function enter(gate: Gate) {
        if (!observing) return;
        calls.push(gate);
        if (gate === cut) {
          entered.resolve();
          await release.promise;
        }
      }
      const options: CursorProviderOptions = { credentials: 'harness-login', settingSources: [], sdk: async () => ({
        ...native, Cursor: {
          models: { async list(input) { await enter('models.list'); return native.Cursor.models.list(input); } },
          auth: {
            async status() { await enter('auth.status'); return { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' }; },
            async login() { throw new Error('Read test'); },
            async logout() { throw new Error('Read test'); },
          },
        },
      }) };
      const { instance, registry } = route === 'registry' ? await open(options)
        : { instance: await createCursorProviderDriver(options).materialize(definition), registry: undefined };
      try {
        const session = await instance.adapter.createSession(app.input);
        const caller = new AbortController();
        observing = true;
        if (site) {
          const before = assert.rejects(Promise.resolve().then(() => read({ instance, session, signal: AbortSignal.abort() })), { name: 'AbortError' });
          assert.equal(await Promise.race([before.then(() => 'aborted'), tick('pending')]), 'aborted');
          assert.deepEqual(calls, []);
        }
        if (site) observer.enter = entering => { if (entering === site) reached.resolve(); };
        if (cut === 'before') caller.abort();
        const receipt = assert.rejects(Promise.resolve().then(() => read({ instance, session, signal: caller.signal })), { name: 'AbortError' });
        if (cut !== 'before') {
          await entered.promise;
          if (site) await reached.promise;
          caller.abort();
        }
        assert.equal(await Promise.race([receipt.then(() => 'aborted'), tick('pending')]), 'aborted');
        assert.deepEqual(calls, cut === 'before' ? [] : gates.slice(0, gates.indexOf(cut) + 1));
      } finally {
        delete observer.enter;
        observing = false;
        release.resolve();
        await (registry ?? instance).dispose();
      }
    });
  }
}

const discoveries = census.waits.flatMap(site => {
  const { owner, expression } = site;
  if (owner.endsWith('waitForDiscovery') || owner.endsWith('optionalPath') ||
    (owner.endsWith('authenticationState.read') && expression === 'refreshProbeCredentials(signal)')) {
    return [{ site, member: 'authenticationState.read' }];
  }
  if (owner.endsWith('checkReadiness') && expression === 'refreshProbeCredentials(signal)') return [{ site, member: 'checkReadiness' }];
  if (owner.endsWith('createInstance.configuration.listConfiguration')) return [{ site, member: 'configuration.listConfiguration' }];
  if (owner.endsWith('.catalog') && expression === 'refreshCredentials(signal)') {
    return [{ site, member: 'adapter.createSession().configuration.listConfiguration' }];
  }
  return [];
});

for (const { member, site } of discoveries) for (const route of ['driver', 'registry'] as const) {
  test(`${route} ${member} abort at census ${site.kind} ${site.owner} ${awaitAddress(site)} during file discovery`, { timeout: 8_000 }, async t => {
    const app = await local(t, async () => {});
    const { workspace, file } = await mcpWorkspace(t);
    const read = cases.get(member)?.read;
    assert(read);
    const options: CursorProviderOptions = { settingSources: ['project'], sdk: app.sdk };
    const { instance, registry } = route === 'registry' ? await open(options)
      : { instance: await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, ...options }).materialize(definition), registry: undefined };
    try {
      const session = await instance.adapter.createSession({ ...app.input, workingDirectory: workspace });
      const gate = holdReads(t, file);
      await assert.rejects(Promise.resolve().then(() => read({ instance, session, signal: AbortSignal.abort() })), { name: 'AbortError' });
      assert.equal(gate.reads, 0);
      const reached = Promise.withResolvers<void>();
      observer.enter = entering => { if (entering === site) reached.resolve(); };
      const caller = new AbortController();
      const work = assert.rejects(Promise.resolve().then(() => read({ instance, session, signal: caller.signal })), { name: 'AbortError' });
      try {
        await Promise.all([gate.scans[0]!.entered.promise, reached.promise]);
        caller.abort();
        assert.equal(await Promise.race([work.then(() => 'aborted'), tick('pending')]), 'aborted');
      } finally {
        delete observer.enter;
        gate.release();
      }
    } finally { await (registry ?? instance).dispose(); }
  });
}

const opening = 'adapter.createSession';
const resumption = 'adapter.resumption.resumeSession';
const configure = 'adapter.createSession().configuration.applyConfigurationSelection';
const preparation = declarations.filter(({ path, hasSignal }) =>
  hasSignal && [opening, resumption, configure].some(method => path === prefix + method)).map(({ path }) => path.slice(prefix.length));
assert.equal(preparation.length, 3);

for (const method of preparation) for (const route of ['driver', 'registry'] as const) {
  const located = census.waits.filter(({ owner, expression }) => expression === 'configuration.validateSelection(selections, signal)' &&
    (method === configure ? owner.endsWith('reconfigure') : owner.endsWith('openAgent')) ||
    owner.endsWith('createCursorConfiguration.validateSelection.models') && method === opening);
  for (const site of [undefined, ...located]) test(`${route} ${method} abort during the native catalog read${site ? ` at census ${site.owner} ${awaitAddress(site)}` : ''} sends no write`, { timeout: 8_000 }, async t => {
    const app = await local(t, async () => {});
    const sdk = await app.sdk();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const diagnostics: string[] = [];
    const sent: string[] = [];
    let observing = false;
    let catalogReads = 0;
    const catalogCut = site && route === 'registry' && method === configure ? 2 : 1;
    const options: CursorProviderOptions = {
      settingSources: [],
      sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent,
        create(input) { if (observing) sent.push('Agent.create'); return sdk.Agent.create(input); },
        resume(id, input) { if (observing) sent.push('Agent.resume'); return sdk.Agent.resume!(id, input); },
      }, Cursor: { ...sdk.Cursor, models: { async list(input) {
        if (observing && ++catalogReads === catalogCut) { entered.resolve(); await release.promise; }
        return sdk.Cursor.models.list(input);
      } } } }),
      onDiagnostic({ reasonCode }) { if (observing && reasonCode.startsWith('cursor_unawaited_call_')) diagnostics.push(reasonCode); },
    };
    const { instance, registry } = route === 'registry' ? await open(options)
      : { instance: await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, ...options }).materialize(definition), registry: undefined };
    try {
      const session = await instance.adapter.createSession(app.input);
      await collect(session.startTurn(turn).outputs);
      if (method === resumption) await session.close({ reason: 'other' });
      const caller = new AbortController();
      observing = true;
      if (site) observer.enter = entering => { if (entering === site) reached.resolve(); };
      const start = (signal: AbortSignal) => Promise.resolve().then(async (): Promise<AgentProviderSession | AgentProviderOperationResult> => {
        const input = { ...app.input, sessionId: parseAgentSessionId('cursor:abort-preflight'), signal };
        if (method === opening) return instance.adapter.createSession(input);
        if (method === resumption) {
          assert.equal(instance.adapter.resumption.kind, 'supported');
          return instance.adapter.resumption.resumeSession({ ...input, binding: session.binding });
        }
        assert.equal(session.configuration.kind, 'selectable');
        return session.configuration.applyConfigurationSelection({ signal, selection: {
          key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
          value: { fieldKind: 'single_select', optionId: 'enabled' },
        } });
      }).then(result => 'status' in result ? result.status : 'opened',
        (error: unknown) => error instanceof Error ? error.name : error);
      if (site) {
        assert.equal(await Promise.race([start(AbortSignal.abort()), tick('pending')]), 'AbortError');
        assert.deepEqual(sent, []);
        assert.equal(catalogReads, 0);
      }
      const work = start(caller.signal);
      await entered.promise;
      if (site) await reached.promise;
      caller.abort();
      const expected = method === configure && (route === 'driver' || site) ? 'canceled' : 'AbortError';
      assert.equal(await Promise.race([work, tick('pending')]), expected);
      release.resolve();
      await tick();
      assert.deepEqual(sent, []);
      assert.deepEqual(diagnostics, []);
    } finally {
      delete observer.enter;
      observing = false;
      release.resolve();
      await (registry ?? instance).dispose();
    }
  });
}
