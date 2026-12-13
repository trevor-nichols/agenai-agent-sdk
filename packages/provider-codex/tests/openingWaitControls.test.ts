// ------------------------------------------------------------------------------------------------
//                openingWaitControls.test.ts - Controls that arrive while a process waits for its own read take effect at once - Dependencies: turnSettingsSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentRequestId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { resumedWithProjectConfiguration, sent, UNSET } from './support/turnSettingsSession.js';

/** Each wait for a read lasts half of this. */
const START_MS = 1_200;
const AT_ONCE_MS = 250;

const methods = (codex: ScriptedCodexProcess) => codex.sentMessages.flatMap((message) => 'method' in message && 'id' in message ? [message.method] : []);

/**
 * A turn whose own Codex process is opening: the resumed process read its configuration, a sandbox mode only an
 * opening carries was selected, and the turn's new process waits for a `config/read` Codex never answers.
 */
async function openingTurn(t: test.TestContext, name: string) {
  const { harness, session } = await resumedWithProjectConfiguration(t, `opening-${name}`, { approval_policy: 'on-request' },
    (count) => count === 1 ? { result: UNSET } : 'unanswered', undefined, { limits: { processStartTimeoutMs: START_MS } });
  await applySelection(session, 'sandbox_mode', 'workspace-write');
  const controller = new AbortController();
  const turnId = parseAgentTurnId(`codex-opening-${name}`);
  const execution = session.startTurn({
    turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }], signal: controller.signal,
  });
  const ended = Array.fromAsync(readProviderOutputs(execution.outputs)).then(() => undefined, () => undefined);
  await waitUntil(() => harness.sessions.length === 2 && sent([harness.sessions[1]!], 'config/read').length === 1, "the opening's read", 2_000);
  return { harness, session, execution, ended, controller, turnId, opening: harness.sessions[1]! };
}

/** Past the end of the wait, the opening process got no native work. */
async function assertNoNativeWork(opening: ScriptedCodexProcess): Promise<void> {
  await delay(START_MS / 2 + 200);
  assert.deepEqual(methods(opening), ['initialize', 'config/read', 'configRequirements/read']);
}

test('an abort during the opening wait ends the turn at once, and nothing is dispatched later', async (t) => {
  const { ended, controller, opening } = await openingTurn(t, 'abort');
  controller.abort();
  await settleWithin(ended, 'the aborted turn to end', AT_ONCE_MS);
  await assertNoNativeWork(opening);
});

test('an interrupt during the opening wait settles at once, and nothing is dispatched later', async (t) => {
  const { session, ended, turnId, opening } = await openingTurn(t, 'interrupt');
  assert.ok(session.interruption.kind === 'supported');
  const result = await settleWithin(Promise.resolve(session.interruption.interruptTurn({ turnId, reason: 'user_requested' })),
    'the interrupt', AT_ONCE_MS);
  assert.equal(result.status, 'canceled');
  await settleWithin(ended, 'the interrupted turn to end', AT_ONCE_MS);
  await assertNoNativeWork(opening);
});

test('a steer during the opening wait is answered at once', async (t) => {
  const { session, turnId, controller } = await openingTurn(t, 'steer');
  assert.ok(session.steering.kind === 'supported');
  const result = await settleWithin(Promise.resolve(session.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Also this.' }] })),
    'the steer', AT_ONCE_MS);
  assert.equal(result.status, 'rejected');
  controller.abort();
});

test('a request answer during the opening wait is answered at once', async (t) => {
  const { execution, controller } = await openingTurn(t, 'answer');
  await assert.rejects(settleWithin(Promise.resolve(execution.resolveRequest({
    resolution: { requestKind: 'approval', requestId: parseAgentRequestId('codex-request-unknown'), disposition: 'canceled' },
  })), 'the request answer', AT_ONCE_MS), /codex_request_context_missing/u);
  controller.abort();
});

test('closing the session during the opening wait ends it at once, and nothing is dispatched later', async (t) => {
  const { session, ended, opening } = await openingTurn(t, 'close');
  await settleWithin(Promise.resolve(session.close({ reason: 'other' })), 'the close', AT_ONCE_MS * 2);
  await settleWithin(ended, 'the turn to end', AT_ONCE_MS);
  await assertNoNativeWork(opening);
});

test('disposing the instance during the opening wait ends it at once, and nothing is dispatched later', async (t) => {
  const { harness, ended, opening } = await openingTurn(t, 'dispose');
  await settleWithin(harness.dispose(), 'the dispose', AT_ONCE_MS * 2);
  await settleWithin(ended, 'the turn to end', AT_ONCE_MS);
  await assertNoNativeWork(opening);
});
