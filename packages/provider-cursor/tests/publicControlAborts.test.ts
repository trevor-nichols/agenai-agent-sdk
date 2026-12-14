import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { AgentProviderOperationResult } from '@agen-ai/agent-runtime';
import type { CursorProviderOptions, CursorSdkModule } from '../src/node/index.js';
import { awaitAddress, observeAwaitSites, type WaitSite } from './support/awaitSites.js';
import { holdReads, mcpWorkspace } from './support/mcpFixtures.js';
import { publicLifecycleCensus } from './support/publicLifecycleCensus.js';

const { waits } = publicLifecycleCensus();
const { observer, deregister } = observeAwaitSites(waits);
test.after(deregister);
const { createCursorProviderDriver } = await import('../src/node/index.js');
const { createScriptedCursorSdk } = await import('../src/testing/index.js');
const { collect, definition, fakeKey, open, sessionInput, turn } = await import('./support.js');
const { compatibility } = await import('./support/recordings.js');
const routes = ['driver', 'registry'] as const;
type Route = typeof routes[number];

async function materialize(route: Route, options: CursorProviderOptions) {
  const { instance, registry } = route === 'registry' ? await open(options)
    : { instance: await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, ...options }).materialize(definition), registry: undefined };
  return { instance, dispose: () => (registry ?? instance).dispose() };
}

function watch(target: WaitSite) {
  const reached = Promise.withResolvers<void>();
  observer.enter = site => { if (site === target) reached.resolve(); };
  return { reached: reached.promise, stop() { delete observer.enter; } };
}

function status(start: () => AgentProviderOperationResult | Promise<AgentProviderOperationResult> | undefined) {
  return Promise.resolve().then(start).then(result => result?.status, (error: unknown) => {
    if (error instanceof Error) return error.name;
    throw error;
  });
}

const signOutCuts = waits.filter(({ owner, expression }) => owner.endsWith('signOut.released') ||
  owner.endsWith('startSignOut.settled.before') || owner.endsWith('startSignOut.settled.status') && expression === 'read()');

for (const site of signOutCuts) for (const route of routes) {
  test(`${route} sign-out abort at ${site.kind} ${site.owner} ${awaitAddress(site)}`, { timeout: 8_000 }, async () => {
    const hasWrite = site.expression === 'read()';
    const joinsDeparted = site.owner.endsWith('signOut.released');
    const sdk = createScriptedCursorSdk(compatibility);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const reports: string[] = [];
    let reads = 0;
    let writes = 0;
    const port: CursorSdkModule = {
      ...sdk, Cursor: { ...sdk.Cursor, auth: {
        async status() {
          if (++reads === (hasWrite ? 2 : 1)) { entered.resolve(); await release.promise; }
          return writes ? { status: 'logged-out' } : { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' };
        },
        async login() { throw new Error('Fixture signs out only.'); },
        async logout() { writes++; },
      } },
    };
    const { instance, dispose } = await materialize(route, {
      settingSources: [], credentials: 'harness-login', sdk: async () => port,
      onDiagnostic({ reasonCode, fieldPath }) { if (fieldPath === 'auth.logout' && reasonCode.startsWith('cursor_unawaited_')) reports.push(reasonCode); },
    });
    const auth = instance.adapter.authentication;
    assert.equal(auth.kind, 'supported');
    const signOut = (signal: AbortSignal) => status(() => auth.signOut?.({ signal }));
    const watched = watch(site);
    try {
      assert.equal(await signOut(AbortSignal.abort()), route === 'driver' ? 'canceled' : 'AbortError');
      assert.deepEqual([reads, writes], [0, 0]);
      if (joinsDeparted) {
        const first = new AbortController();
        const receipt = signOut(first.signal);
        await entered.promise;
        first.abort();
        assert.equal(await receipt, 'canceled');
      }
      const caller = new AbortController();
      const receipt = signOut(caller.signal);
      await Promise.all([entered.promise, watched.reached]);
      caller.abort();
      assert.equal(await Promise.race([receipt, tick('pending')]), hasWrite ? 'accepted' : 'canceled');
      assert.equal(writes, Number(hasWrite));
    } finally { watched.stop(); release.resolve(); await dispose(); }
    assert.equal(writes, Number(hasWrite));
    assert.deepEqual(reports, hasWrite ? ['cursor_unawaited_call_completed'] : []);
  });
}

const cancelCuts = waits.filter(({ owner }) => owner.endsWith('authentication.cancel.receipt'));
for (const site of cancelCuts) for (const route of routes) {
  test(`${route} login cancellation abort at ${site.kind} ${site.owner} ${awaitAddress(site)}`, { timeout: 8_000 }, async () => {
    const sdk = createScriptedCursorSdk(compatibility);
    const release = Promise.withResolvers<void>();
    const reports: string[] = [];
    let logins = 0;
    const port: CursorSdkModule = {
      ...sdk, Cursor: { ...sdk.Cursor, auth: {
        async status() { return { status: 'logged-out' }; },
        async logout() { throw new Error('Fixture signs in only.'); },
        async login(input) {
          logins++;
          input?.onLoginUrl?.('https://cursor.com/login?challenge=fixture-cancel');
          await release.promise;
          return { apiKey: fakeKey, apiKeyExpiresAtMs: Date.now() + 60_000 };
        },
      } },
    };
    const { instance, dispose } = await materialize(route, { credentials: 'harness-login', settingSources: [], sdk: async () => port,
      onDiagnostic({ reasonCode, fieldPath }) { if (fieldPath === 'auth.login' && reasonCode.startsWith('cursor_unawaited_')) reports.push(reasonCode); },
    });
    const auth = instance.adapter.authentication;
    assert.equal(auth.kind, 'supported');
    const attemptId = 'census:cancel';
    const cancel = (signal: AbortSignal) => status(() => auth.cancel({ attemptId, signal, reason: 'user_requested' }));
    const loginCaller = new AbortController();
    const watched = watch(site);
    try {
      assert.equal(await cancel(AbortSignal.abort()), route === 'driver' ? 'canceled' : 'AbortError');
      assert.equal(logins, 0);
      const reader = auth.start({ attemptId, flow: 'browser', signal: loginCaller.signal })[Symbol.asyncIterator]();
      const first = await reader.next();
      assert(!first.done && first.value.kind === 'authentication');
      assert.equal(first.value.progress.status, 'awaiting_user');
      const caller = new AbortController();
      const receipt = cancel(caller.signal);
      await watched.reached;
      loginCaller.abort();
      caller.abort();
      assert.equal(await Promise.race([receipt, tick('pending')]), 'accepted');
      assert.equal(logins, 1);
      assert.deepEqual(reports, []);
    } finally { watched.stop(); release.resolve(); await dispose(); }
    assert.deepEqual(reports, ['cursor_unawaited_call_completed']);
  });
}

const loginPreparation = waits.filter(({ owner, expression }) => owner.endsWith('start.run.before') ||
  owner.endsWith('start.run') && expression.startsWith('credentialGuard.refreshMcpCredentials'));

for (const site of loginPreparation) for (const route of routes) {
  test(`${route} login preflight abort at ${site.kind} ${site.owner} ${awaitAddress(site)}`, { timeout: 8_000 }, async t => {
    const readingAccount = site.owner.endsWith('start.run.before');
    const { file } = await mcpWorkspace(t);
    const sdk = createScriptedCursorSdk(compatibility);
    const statusEntered = Promise.withResolvers<void>();
    const releaseStatus = Promise.withResolvers<void>();
    let logins = 0;
    let statusReads = 0;
    const port: CursorSdkModule = { ...sdk, getDefaultSdkAuthPath: () => file, Cursor: { ...sdk.Cursor, auth: {
      async status() {
        statusReads++;
        statusEntered.resolve();
        await releaseStatus.promise;
        return { status: 'logged-out' };
      },
      async login() {
        logins++;
        return { apiKey: fakeKey, apiKeyExpiresAtMs: Date.now() + 60_000 };
      },
      async logout() { throw new Error('Fixture signs in only.'); },
    } } };
    const { instance, dispose } = await materialize(route, { credentials: 'harness-login', settingSources: [], sdk: async () => port });
    const auth = instance.adapter.authentication;
    assert.equal(auth.kind, 'supported');
    const read = (signal: AbortSignal) => Promise.resolve().then(() => auth.start({
      attemptId: 'census:login-preparation', flow: 'browser', signal,
    })[Symbol.asyncIterator]().next()).then(result =>
      result.done ? 'done' : result.value.kind === 'authentication' ? result.value.progress.status : 'unexpected output',
    (error: unknown) => {
      if (error instanceof Error) return error.name;
      throw error;
    });
    // SDK login ownership and the guard use the physical path, even under a symlinked TMPDIR.
    const held = readingAccount ? undefined : holdReads(t, await realpath(file));
    const watched = watch(site);
    try {
      assert.equal(await Promise.race([read(AbortSignal.abort()), tick('pending')]), route === 'driver' ? 'canceled' : 'AbortError');
      assert.deepEqual([held?.reads ?? 0, statusReads, logins], [0, 0, 0]);
      const caller = new AbortController();
      const receipt = read(caller.signal);
      await Promise.all([watched.reached, held?.scans[0]?.entered.promise ?? statusEntered.promise]);
      caller.abort();
      assert.equal(await Promise.race([receipt, tick('pending')]), 'canceled');
      assert.equal(logins, 0);
    } finally {
      watched.stop();
      held?.release();
      releaseStatus.resolve();
      await dispose();
    }
    assert.equal(logins, 0);
  });
}

const steeringCuts = waits.filter(({ owner, expression }) => owner.endsWith('createCursorSteering.steer') &&
  (expression === 'awaitSignal' || expression.startsWith('awaitSignal(') || expression === 'attempt.consumed.promise'));

for (const site of steeringCuts) for (const route of routes) {
  test(`${route} steering abort at ${site.kind} ${site.expression} ${awaitAddress(site)}`, { timeout: 8_000 }, async () => {
    const startup = site.expression !== 'attempt.consumed.promise';
    const sdk = createScriptedCursorSdk(compatibility);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const reports: string[] = [];
    let steers = 0;
    const port: CursorSdkModule = {
      ...sdk, Agent: { ...sdk.Agent, async create(options) {
        const agent = await sdk.Agent.create(options);
        return { ...agent, async send(...args) {
          if (startup) {
            entered.resolve();
            await release.promise;
          }
          const run = await agent.send(...args);
          return { ...run,
            async *stream() {
              if (!startup) {
                entered.resolve();
                await release.promise;
              }
              yield* run.stream();
            },
            async steer() { steers++; return 'complete_delivered'; },
          };
        } };
      } },
    };
    const { instance, dispose } = await materialize(route, { settingSources: [], sdk: async () => port,
      onDiagnostic({ reasonCode, fieldPath }) { if (fieldPath === 'run.steer' && reasonCode.startsWith('cursor_unawaited_')) reports.push(reasonCode); },
    });
    let output: Promise<unknown> | undefined;
    const watched = watch(site);
    try {
      const session = await instance.adapter.createSession(sessionInput);
      assert.equal(session.steering.kind, 'supported');
      const { steerTurn } = session.steering;
      const steer = (signal: AbortSignal) => Promise.resolve().then(() => steerTurn({
        turnId: turn.turnId, parts: [{ type: 'text', text: 'Offline follow-up.' }], signal,
      })).then(result => result.status, (error: unknown) => {
        if (error instanceof Error) return error.name;
        throw error;
      });
      output = collect(session.startTurn(turn).outputs);
      void output.catch(() => undefined);
      await entered.promise;
      assert.equal(await steer(AbortSignal.abort()), route === 'driver' ? 'rejected' : 'AbortError');
      assert.equal(steers, 0);
      const caller = new AbortController();
      const result = steer(caller.signal);
      await watched.reached;
      caller.abort();
      assert.equal(await Promise.race([result, tick('pending')]), startup ? 'rejected' : 'delivery_uncertain');
      assert.equal(steers, Number(!startup));
      assert.equal(await Promise.race([output.then(() => 'completed'), tick('pending')]), 'pending');
    } finally { watched.stop(); release.resolve(); await output; await dispose(); }
    assert.deepEqual(reports, startup ? [] : ['cursor_unawaited_call_completed']);
  });
}
