// ------------------------------------------------------------------------------------------------
//                fifthLifecycleReview.test.ts - Native output after response and control settlement
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform } from 'node:stream';
import test from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import type { GrokBuildPeerTurn } from '@agen-ai/provider-grok-build/testing';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

const sessionId = GROK_BUILD_TEST_THREAD_ID;
function message(turn: GrokBuildPeerTurn, text: string) {
  turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
}

test('a repeated Grok interruption joins the first receipt while cleanup is pending', { timeout: 8_000 }, async (t) => {
  const cleanupEntered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    processFactory(launch) {
      const child = harness.peer.processFactory(launch);
      return { ...child, async terminate() { cleanupEntered.resolve(); await release.promise; await child.terminate(); } };
    },
  }, script: {
    async onPrompt(turn) { message(turn, 'Active controlled turn'); await release.promise; return done(turn); },
    onCancel() { harness.peer.exit(9); },
  } });
  t.after(async () => { release.resolve(); await harness.cleanup(); });
  const session = await harness.openSession();
  assert.equal(session.interruption.kind, 'supported');
  const command = grokBuildTurnCommand();
  const reading = (async () => {
    for await (const output of session.startTurn(command).outputs) {
      if (output.kind === 'event' && output.event.type === 'content.delta') ready.resolve();
    }
  })();
  void reading.catch(() => undefined);
  await ready.promise;
  const interrupt = session.interruption.interruptTurn;
  const first = Promise.resolve(interrupt({ turnId: command.turnId, reason: 'user_requested' }));
  await cleanupEntered.promise;
  await setImmediate();
  const second = Promise.resolve(interrupt({ turnId: command.turnId, reason: 'user_requested' }));
  const settledEarly = await Promise.race([second, setTimeout(30, 'cleanup still pending')]);
  release.resolve();
  assert.equal(settledEarly, 'cleanup still pending');
  assert.deepEqual(await Promise.all([first, second]), [{ status: 'accepted' }, { status: 'accepted' }]);
  await assert.rejects(reading, { name: 'ProviderTurnUncertaintyError' });
  assert.equal(harness.peer.received.filter(({ method }) => method === 'session/cancel').length, 1);
});

test('a Grok prompt response is followed by its final buffered assistant frame before success', async (t) => {
  const release = Promise.withResolvers<void>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    processFactory(launch) {
      const child = harness.peer.processFactory(launch);
      const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
        if (String(chunk).includes('Final buffered text')) void setTimeout(35).then(() => callback(null, chunk));
        else callback(null, chunk);
      } }));
      return { ...child, stdout };
    },
  }, script: { async onPrompt(turn) {
    turn.respond(turn.prompt.id!, done(turn));
    message(turn, 'Final buffered text');
    harness.peer.exit(0);
    await release.promise;
    return done(turn);
  } } });
  t.after(async () => { release.resolve(); await harness.cleanup(); });
  const execution = await harness.startTurn(grokBuildTurnCommand());
  const observed: string[] = [];
  for await (const output of execution.outputs) {
    if (output.kind !== 'event') continue;
    if (output.event.type === 'content.delta') observed.push(output.event.payload.delta);
    if (output.event.type === 'turn.completed') observed.push(output.event.payload.outcome);
  }
  assert.deepEqual(observed, ['Final buffered text', 'completed']);
});

test('Grok ignores an additive session method and reports only a content-free diagnostic', async (t) => {
  const diagnostics: ProviderDiagnostic[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { onDiagnostic: (value) => diagnostics.push(value) },
    script: { async onPrompt(turn) {
      turn.notify('session/future_telemetry', { sessionId, privateMarker: 'fixture-private-data' });
      message(turn, 'Transcript still works');
      return done(turn);
    } },
  });
  t.after(harness.cleanup);
  const execution = await harness.startTurn(grokBuildTurnCommand());
  const events = (await Array.fromAsync(execution.outputs)).flatMap((output) => output.kind === 'event' ? [output.event] : []);
  assert.equal(events.at(-1)?.type, 'turn.completed');
  assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []), ['Transcript still works']);
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['grok_build_acp_unknown_session_notification']);
  assert.doesNotMatch(JSON.stringify(diagnostics), /future_telemetry|fixture-private-data/u);
});

test('the entered Grok prompt deadline reports a diagnostic before cleanup ends', { timeout: 6_000 }, async (t) => {
  const release = Promise.withResolvers<void>();
  const diagnostics: ProviderDiagnostic[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { onDiagnostic: (value) => diagnostics.push(value) },
    script: { async onPrompt(turn) { await release.promise; return done(turn); } },
  });
  t.after(async () => { release.resolve(); await harness.cleanup(); });
  await harness.openSession();
  const execution = await harness.startTurn({ ...grokBuildTurnCommand(), deadlineAt: new Date(Date.now() + 650).toISOString() });
  await assert.rejects(Array.fromAsync(execution.outputs), { name: 'ProviderTurnUncertaintyError' });
  assert.equal(harness.peer.received.filter(({ method }) => method === 'session/prompt').length, 1);
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['grok_build_prompt_timeout']);
});
