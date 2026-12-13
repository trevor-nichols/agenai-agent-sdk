// ------------------------------------------------------------------------------------------------
//                applicationCallbacks.test.ts - The application's callbacks never own the harness (D47, P1-4, P1-6, P1-7)
// ------------------------------------------------------------------------------------------------
// Application callbacks cannot change an opening, a turn or a diagnostic. The wire check also
// confirms a member's prompt carries the native origin Claude expects.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { result } from './support/planPeer.js';
import { openDriverInstance, runTestTurn, sessionConfiguration } from './support/harness.js';
import { gate } from './support/learning.js';
import { drain, INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, until, userFramesIn } from './support/realPeer.js';

for (const direct of [true, false]) {
  const route = direct ? 'raw' : 'registry';
  for (const throws of [true, false]) test(`${route} binding and turn observers ${throws ? 'throw' : 'reject'} without changing their operations`, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [{ awaitUser: 'binding-turn' }, { write: result('binding-turn', 1) }] },
      { onDiagnostic: (entry) => reports.push(entry) }, direct);
    const observer = () => {
      if (throws) throw new Error('application observer failed');
      return Promise.reject(new Error('application observer failed'));
    };
    const session = await peer.instance.adapter.createSession({
      sessionId: parseAgentSessionId('callback-is-advisory'), workingDirectory: peer.directory, configuration: sessionConfiguration, onBindingCreated: observer,
    });
    const turn = session.startTurn({ turnId: parseAgentTurnId('callback-turn'), interactionMode: 'default',
      parts: [{ type: 'text', text: 'Go.' }], onProviderExecutionStarted: observer });
    const events = await drain(turn.outputs[Symbol.asyncIterator]());
    assert.equal((events.at(-1)!.payload as { outcome: string }).outcome, 'completed');
    assert.equal(reports.filter(({ reasonCode }) => reasonCode === 'claude_code_application_callback_failed').length, 2);
    await session.close({ reason: 'shutdown' });
  });
}

test('a member\'s prompt reaches Claude stamped human, as the SDK requires of keyboard input', { timeout: 30_000 }, async (t) => {
  const result = { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', session_id: PEER_SESSION,
    uuid: peerUuid(30_000), user_message_uuids: ['prompt-1'], result: 'Done.' };
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [{ awaitUser: 'prompt-1' }, { write: result }] });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  await drain(opened.startTurn({ turnId: parseAgentTurnId('turn-member'), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] } as never)
    .outputs[Symbol.asyncIterator]());
  await until(async () => userFramesIn(await traffic()).length === 1);
  const [frame] = userFramesIn(await traffic());
  assert.deepEqual((JSON.parse(frame!.in!) as { origin?: unknown }).origin, { kind: 'human' });
});

test('a promise an application callback returns may reject: onDiagnostic, the display policy and onBindingCreated never leave an unhandled rejection', { timeout: 30_000 }, async (t) => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', record);
  t.after(() => { process.off('unhandledRejection', record); });
  const calls = { diagnostics: 0, display: 0 };
  // A held report read past a short budget makes the opening report `claude_code_credentials_unsettled`.
  const reads = gate(true);
  t.after(async () => reads.release());
  const { instance, directory } = await openDriverInstance(t, ['structured-output'], {
    limits: { credentialReadMs: 20 },
    onDiagnostic: (async () => { calls.diagnostics += 1; throw new Error('the diagnostics sink is down'); }) as never,
    displayPolicy: (async () => { calls.display += 1; throw new Error('the display policy failed'); }) as never,
  }, reads);
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-callbacks'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: async () => { throw new Error('the binding store is down'); } } as never);
  t.after(() => session.close({ reason: 'shutdown' }));
  reads.release();
  await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await delay(50);
  assert.ok(calls.diagnostics > 0 && calls.display > 0, 'each callback was called');
  assert.deepEqual(unhandled, []);
});
