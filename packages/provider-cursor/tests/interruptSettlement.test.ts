import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createCursorProviderDriver } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { compatibility } from './support/recordings.js';
import { collect, definition, fakeKey, sessionInput, turn } from './support.js';

for (const mode of ['ordinary end', 'second interrupt', 'second refusal', 'close retry', 'dispose retry'] as const) {
  test(`a refused cancel keeps its own receipt across ${mode}`, async () => {
    const sdk = createScriptedCursorSdk(compatibility);
    const streaming = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    let calls = 0;
    const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, settingSources: [],
      limits: { closeTimeoutMs: 100, disposeTimeoutMs: 250 },
      sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options) {
        const agent = await sdk.Agent.create(options);
        return { ...agent, async send(...args: Parameters<typeof agent.send>) {
          const run = await agent.send(...args);
          return { ...run, async *stream() { streaming.resolve(); await end.promise; yield* run.stream(); },
            async cancel() {
              if (++calls === 1) { entered.resolve(); await answer.promise; throw new Error('cancel refused'); }
              if (mode === 'second refusal') throw new Error('retry refused');
              await run.cancel(); end.resolve();
            } };
        } };
      } } }),
    }).materialize(definition);
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const output = collect(session.startTurn(turn).outputs);
      await streaming.promise;
      const port = session.interruption;
      if (port.kind !== 'supported') throw new Error('Expected interrupt support');
      const interrupt = () => port.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
      if (mode === 'close retry' || mode === 'dispose retry') {
        const closing = session.close({reason: 'other'});
        await entered.promise;
        answer.resolve();
        assert.deepEqual(await closing, {cleanup: 'owed'});
        assert.deepEqual(await (mode === 'close retry' ? session.close({reason: 'other'}) : instance.dispose()), {cleanup: 'completed'});
        assert.equal(calls, 2);
      } else {
        const first = interrupt();
        await entered.promise;
        const joined = mode === 'second refusal' ? interrupt() : undefined;
        answer.resolve();
        await tick();
        const retry = mode === 'ordinary end' ? undefined : interrupt();
        await tick();
        end.resolve();
        assert.equal((await first).status, 'failed');
        if (joined) assert.equal((await joined).status, 'failed');
        if (retry) {
          assert.equal((await retry).status, mode === 'second refusal' ? 'failed' : 'canceled');
          assert.equal(calls, 2);
        }
      }
      end.resolve(); await output;
    } finally { end.resolve(); answer.resolve(); await instance.dispose(); }
  });
}

for (const waiter of ['close timeout', 'interrupt remains', 'rejoined interrupt', 'internal disposal', 'close joins an interrupt'] as const) {
  test(`native cancel diagnostics count application waits through ${waiter}`, async () => {
    const sdk = createScriptedCursorSdk(compatibility);
    const streaming = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const late: string[] = [];
    const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, settingSources: [],
      limits: { closeTimeoutMs: waiter === 'close joins an interrupt' ? 500 : 25, disposeTimeoutMs: 500 },
      onDiagnostic({ reasonCode, fieldPath }) { if (fieldPath === 'run.cancel') late.push(reasonCode); },
      sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options) {
        const agent = await sdk.Agent.create(options);
        return { ...agent, async send(...args: Parameters<typeof agent.send>) {
          const run = await agent.send(...args);
          return { ...run, async *stream() { streaming.resolve(); await release.promise; yield* run.stream(); },
            async cancel() { entered.resolve(); await release.promise; await run.cancel(); } };
        } };
      } } }),
    }).materialize(definition);
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const output = collect(session.startTurn(turn).outputs);
      await streaming.promise;
      if (session.interruption.kind !== 'supported') throw new Error('Expected interruption');
      const interrupt = (signal?: AbortSignal) => session.interruption.kind === 'supported' && session.interruption.interruptTurn({
        turnId: turn.turnId, reason: 'user_requested', ...(signal ? { signal } : {}),
      });
      const caller = new AbortController();
      let waiting = waiter === 'interrupt remains' ? interrupt()
        : waiter === 'close joins an interrupt' ? interrupt(caller.signal) : undefined;
      const closing = waiter === 'internal disposal' ? instance.dispose() : session.close({ reason: 'other' });
      await entered.promise;
      if (waiter === 'close joins an interrupt') {
        caller.abort();
        assert.deepEqual(await waiting, { status: 'accepted' });
      } else if (waiter !== 'internal disposal') assert.deepEqual(await closing, { cleanup: 'owed' });
      if (waiter === 'rejoined interrupt') waiting = interrupt();
      assert.deepEqual(late, []);
      release.resolve();
      await Promise.all([output, waiting, closing]);
      const departed = waiter === 'close timeout';
      // Close's one late report of its own writes goes once its attempt has settled.
      for (let round = 0; round < 20 && departed && !late.length; round++) await tick();
      assert.deepEqual(late, departed ? ['cursor_unawaited_call_completed'] : []);
    } finally { release.resolve(); await instance.dispose(); }
  });
}
