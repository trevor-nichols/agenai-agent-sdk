// ------------------------------------------------------------------------------------------------
//                eventStream.test.ts - OpenCode's heartbeats keep the event stream alive; silence ends it
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import {
  createOpenCodeHarness,
  openCodeSyntheticTurn,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
  select,
  until,
} from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';

const sessionID = OPENCODE_TEST_SESSION;
// The silence counts from the subscription, so it must outlast a loaded machine's wait for `server.connected`.
const SILENCE_MS = 2_000;

test('heartbeat comments keep a quiet event stream alive past eventSilenceMs', { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  // OpenCode sends nothing between asking and its reply but heartbeats, and the reply waits for the member's answer.
  const quiet: OpenCodeRecordedEvent[] = [
    { event: { type: 'permission.asked', data: { id: 'per_quiet', sessionID, action: 'shell', resources: ['ls'], save: [] } } },
    { gate: 'permission:per_quiet', event: { type: 'permission.replied', data: { sessionID, requestID: 'per_quiet', reply: 'once' } } },
  ];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(quiet)], heartbeatMs: 50 },
    { options: { limits: { serverStartTimeoutMs: 10_000, eventSilenceMs: SILENCE_MS }, onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    const execution = session.startTurn(openCodeTurn('Wait for me'));
    let outcome: string | undefined;
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      if (output.event.type === 'turn.completed') outcome = output.event.payload.outcome;
      if (output.event.type !== 'request.opened') continue;
      await delay(3 * SILENCE_MS);
      await execution.resolveRequest({ resolution: select(output.event.payload.request, 'once') });
    }
    assert.equal(outcome, 'completed');
    assert.deepEqual(diagnostics, []);
    assert.equal(harness.requests().filter((entry) => entry.kind === 'launch').length, 1);
  } finally {
    await harness.dispose();
  }
});

test('eventSilenceMs of silence ends the turn as uncertain and reports one opencode_transport_timeout', { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const text = { sessionID, assistantMessageID: 'msg_silent_text', ordinal: 0 };
  // The recorded 15 s heartbeat never comes within the test, and the turn's success is never sent.
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([{ event: { type: 'session.text.started', data: text } }]).slice(0, -1)] },
    { options: { limits: { serverStartTimeoutMs: 10_000, eventSilenceMs: 2 * SILENCE_MS }, onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    await assert.rejects(runOpenCodeTurn(session, openCodeTurn('Work')), { name: 'ProviderTurnUncertaintyError' });
    await until(() => diagnostics.length > 0, 'the diagnostic');
    await delay(300);
    assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.reasonCode), ['opencode_transport_timeout']);
  } finally {
    await harness.dispose();
  }
});
