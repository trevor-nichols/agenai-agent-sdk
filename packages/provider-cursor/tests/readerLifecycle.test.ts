import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createCursorProviderDriver, type CursorProviderOptions, type CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, fakeKey, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';

const routes = ['driver', 'registry'] as const;
const done = { done: true, value: undefined };
const cause = new Error('The fixture reader left.');

async function materialize(route: typeof routes[number], options: CursorProviderOptions) {
  const { instance, registry } = route === 'registry' ? await open(options)
    : { instance: await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, ...options }).materialize(definition), registry: undefined };
  return { instance, dispose: () => (registry ?? instance).dispose() };
}

for (const route of routes) {
  test(`${route} throwing into a pending turn reader releases it and interrupts Cursor`, { timeout: 8_000 }, async () => {
    const sdk = createScriptedCursorSdk(compatibility);
    const running = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<void>();
    let interrupts = 0;
    const port: CursorSdkModule = { ...sdk, Agent: { ...sdk.Agent, async create(options) {
      const agent = await sdk.Agent.create(options);
      return { ...agent, async send(...args) {
        const run = await agent.send(...args);
        return { ...run,
          async *stream() { running.resolve(); await release.promise; },
          async wait() { await release.promise; return { id: compatibility.result.id, status: 'cancelled' }; },
          async cancel() { interrupts++; canceled.resolve(); },
        };
      } };
    } } };
    const { instance, dispose } = await materialize(route, { settingSources: [], sdk: async () => port });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const reader = session.startTurn(turn).outputs[Symbol.asyncIterator]();
      const first = await reader.next();
      assert(!first.done && first.value.kind === 'event');
      assert.equal(first.value.event.type, 'turn.started');
      await running.promise;
      assert.equal(await Promise.race([canceled.promise.then(() => 'canceled'), tick('pending')]), 'pending');
      const pending = reader.next();
      void Promise.resolve(pending).catch(() => undefined);
      assert(reader.throw, 'The iterator supports throw().');
      const throwing = assert.rejects(reader.throw(cause), error => error === cause);
      assert.deepEqual(await Promise.race([Promise.all([pending, throwing]), tick('pending')]), [done, undefined]);
      await canceled.promise;
      assert.equal(interrupts, 1);
      assert.deepEqual(await reader.next(), done);
      const closing = Promise.resolve(session.close({ reason: 'other' }));
      assert.equal(await Promise.race([closing, tick('pending')]), 'pending');
      release.resolve();
      await closing;
    } finally { release.resolve(); await dispose(); }
  });

  test(`${route} throwing into a pending login reader releases it and stops its native attempt`, { timeout: 8_000 }, async () => {
    const sdk = createScriptedCursorSdk(compatibility);
    const release = Promise.withResolvers<void>();
    const nativeStop = Promise.withResolvers<void>();
    const port: CursorSdkModule = { ...sdk, Cursor: { ...sdk.Cursor, auth: {
      async status() { return { status: 'logged-out' }; },
      async logout() { throw new Error('Fixture signs in only.'); },
      async login(input) {
        input?.onLoginUrl?.('https://cursor.com/login?challenge=fixture-reader');
        input?.signal?.addEventListener('abort', () => nativeStop.resolve(), { once: true });
        await release.promise;
        return { apiKey: fakeKey, apiKeyExpiresAtMs: Date.now() + 60_000 };
      },
    } } };
    const { instance, dispose } = await materialize(route, { credentials: 'harness-login', settingSources: [], sdk: async () => port });
    try {
      const auth = instance.adapter.authentication;
      assert.equal(auth.kind, 'supported');
      const reader = auth.start({ attemptId: 'fixture:reader-throw', flow: 'browser' })[Symbol.asyncIterator]();
      const first = await reader.next();
      assert(!first.done && first.value.kind === 'authentication');
      assert.equal(first.value.progress.status, 'awaiting_user');
      const pending = reader.next();
      void Promise.resolve(pending).catch(() => undefined);
      assert(reader.throw, 'The iterator supports throw().');
      const throwing = assert.rejects(reader.throw(cause), error => error === cause);
      assert.deepEqual(await Promise.race([Promise.all([pending, throwing]), tick('pending')]), [done, undefined]);
      await nativeStop.promise;
      assert.deepEqual(await reader.next(), done);
    } finally { release.resolve(); await dispose(); }
  });

  test(`${route} an aborted pull after a native publication diagnostic delivers no buffered turn output`, { timeout: 8_000 }, async () => {
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: [
      { source: 'delta', payload: { type: 'text-delta', text: 'Buffered output.', futureFixtureField: true } },
    ] });
    const diagnostic = Promise.withResolvers<void>();
    const { instance, dispose } = await materialize(route, {
      settingSources: [], sdk: async () => sdk,
      onDiagnostic({ reasonCode, fieldPath }) {
        if (reasonCode === 'cursor_native_field_unknown' && fieldPath?.endsWith('futureFixtureField')) diagnostic.resolve();
      },
    });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const caller = new AbortController();
      const reader = session.startTurn({ ...turn, signal: caller.signal }).outputs[Symbol.asyncIterator]();
      const first = await reader.next();
      assert(!first.done && first.value.kind === 'event');
      assert.equal(first.value.event.type, 'turn.started');
      await diagnostic.promise;
      caller.abort();
      await assert.rejects(reader.next(), { name: 'AbortError' });
      const peer = await instance.adapter.createSession({ ...sessionInput, sessionId: parseAgentSessionId('fixture:peer-reader') });
      const peerOutput = events(await collect(peer.startTurn(turn).outputs));
      assert.equal(peerOutput.flatMap(event => event.type === 'content.delta' ? [event.payload.delta] : []).join(''), 'Buffered output.');
      assert.equal(peerOutput.findLast(event => event.type === 'turn.completed')?.payload.outcome, 'completed');
    } finally { await dispose(); }
  });

  test(`${route} idle return releases the reader while an old configuration lease is still closing`, { timeout: 8_000 }, async () => {
    const sdk = createScriptedCursorSdk(compatibility);
    const closingOld = Promise.withResolvers<void>();
    const releaseOld = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    const releaseRun = Promise.withResolvers<void>();
    let oldCloses = 0;
    const port: CursorSdkModule = { ...sdk, Agent: { ...sdk.Agent,
      async create(options) {
        const agent = await sdk.Agent.create(options);
        return { ...agent, async [Symbol.asyncDispose]() {
          oldCloses++;
          closingOld.resolve();
          await releaseOld.promise;
          await agent[Symbol.asyncDispose]();
        } };
      },
      async resume(id, options) {
        const agent = await sdk.Agent.resume!(id, options);
        return { ...agent, async send(...args) {
          const run = await agent.send(...args);
          return { ...run,
            async *stream() { running.resolve(); await releaseRun.promise; yield* run.stream(); },
          };
        } };
      },
    } };
    const { instance, dispose } = await materialize(route, { settingSources: [], sdk: async () => port });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      await collect(session.startTurn(turn).outputs);
      assert.equal(session.configuration.kind, 'selectable');
      const selection = new AbortController();
      const selecting = session.configuration.applyConfigurationSelection({ signal: selection.signal, selection: {
        key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
        value: { fieldKind: 'single_select', optionId: 'enabled' },
      } });
      await closingOld.promise;
      selection.abort();
      assert.equal((await selecting).status, 'accepted');

      const caller = new AbortController();
      const reader = session.startTurn({ ...turn,
        turnId: parseAgentTurnId('turn:configured'), signal: caller.signal,
      }).outputs[Symbol.asyncIterator]();
      assert.equal((await reader.next()).done, false);
      await running.promise;
      assert.deepEqual(await Promise.race([reader.return?.(), tick('pending')]), done);
      assert.equal(caller.signal.aborted, false);
      const disposing = Promise.resolve(dispose());
      releaseRun.resolve();
      assert.equal(await Promise.race([disposing, tick('pending')]), 'pending');
      releaseOld.resolve();
      const disposed = await disposing;
      if (route === 'driver') assert.deepEqual(disposed, { cleanup: 'completed' });
      assert.equal(oldCloses, 1);
    } finally { releaseRun.resolve(); releaseOld.resolve(); await dispose(); }
  });
}
