// ------------------------------------------------------------------------------------------------
//                interruptionSettlement.test.ts - Pre-prompt native interruption settlement
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import { createGrokBuildAdapterHarness, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

test('interrupting plan selection waits for Grok’s native preparation and sends no prompt', { timeout: 6_000 }, async (t) => {
  const modeRequest = Promise.withResolvers<unknown>();
  const finishMode = Promise.withResolvers<void>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    onRequest(message) {
      if (message.method !== 'session/set_mode') return undefined;
      modeRequest.resolve(message.params);
      return finishMode.promise.then(() => ({}));
    },
  } });
  t.after(async () => {
    finishMode.resolve();
    await harness.cleanup();
  });
  const turn = { ...grokBuildTurnCommand(), interactionMode: 'plan' } as const;
  const running = await harness.startTurn(turn);
  const drain = Promise.allSettled([Array.fromAsync(running.outputs)]);
  assert.deepEqual(await modeRequest.promise, { sessionId: '01a1ec22-3a8f-7e92-a7db-38725e98671c', modeId: 'plan' });
  let settled = false;
  const interrupt = harness.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' }).then((result) => {
    settled = true;
    return result;
  });
  await setImmediate();
  assert.equal(settled, false);
  assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/prompt'), []);
  finishMode.resolve();
  assert.deepEqual(await interrupt, { status: 'canceled' });
  await drain;
  assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/prompt'), []);
  assert.deepEqual(harness.peer.terminations, [1]);
});

test('an unacknowledged Grok interruption reports a diagnostic and stays accepted', { timeout: 6_000 }, async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const diagnostics: ProviderDiagnostic[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    limits: { cancelGraceMs: 75 }, onDiagnostic: (event) => diagnostics.push(event),
  }, script: { async onPrompt(turn) { entered.resolve(); await release.promise; return done(turn); } } });
  t.after(async () => { release.resolve(); await harness.cleanup(); });
  const command = grokBuildTurnCommand();
  const turn = await harness.startTurn(command);
  const reading = assert.rejects(Array.fromAsync(turn.outputs), { name: 'ProviderTurnUncertaintyError' });
  await entered.promise;
  const receipt = await harness.interruptTurn({ turnId: command.turnId, reason: 'user_requested' });
  assert.deepEqual(receipt, { status: 'accepted' });
  await reading;
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['grok_build_turn_cancel_timeout']);
  assert.equal(harness.peer.received.filter(({ method }) => method === 'session/cancel').length, 1);
});

for (const stopReason of ['cancelled', 'fixture_future_stop']) {
  test(`public interruption requires a native cancellation stop, got ${stopReason}`, { timeout: 5_000 }, async (t) => {
    const entered = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<void>();
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      provider: { limits: { cancelGraceMs: 1_000 } },
      script: {
      onCancel() { canceled.resolve(); },
      async onPrompt(turn) {
        entered.resolve();
        await canceled.promise;
        return { ...done(turn), stopReason };
      },
    } });
    t.after(async () => { canceled.resolve(); await harness.cleanup(); });
    const command = grokBuildTurnCommand();
    const turn = await harness.startTurn(command);
    const reading = Array.fromAsync(turn.outputs);
    await entered.promise;
    const expected = stopReason === 'cancelled';
    assert.deepEqual(await harness.interruptTurn({ turnId: command.turnId, reason: 'user_requested' }),
      { status: expected ? 'canceled' : 'accepted' });
    const events = await reading;
    assert.ok(events.some((entry) => entry.kind === 'event' && entry.event.type === 'turn.completed'
      && entry.event.payload.outcome === (expected ? 'canceled' : 'failed')));
  });
}
