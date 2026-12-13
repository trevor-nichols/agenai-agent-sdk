// ------------------------------------------------------------------------------------------------
//                requestDelivery.test.ts - What a request resolution reports, from OpenCode's answer (D49)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentRequest, AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentRequestResolutionResult } from '@agen-ai/agent-runtime';

import type { OpenCodeRecording, OpenCodeScriptedScenario } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeTurn, select } from './support/harness.js';

const FIRST = 'per_1eeafafb5001RpFGOq5Fy4LfIG';
const QUESTION = 'frm_1eeb2353f001np7tF7L30DI9S5';

/** `once` for a permission; a question's first listed choice. */
function answer(request: AgentRequest): AgentRequestResolution {
  if (request.requestKind === 'approval') return select(request, 'once');
  assert.ok(request.requestKind === 'elicitation' && request.fields[0]?.kind === 'single_select');
  const field = request.fields[0];
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
    answers: [{ fieldId: field.fieldId, kind: 'single_select', value: field.options[0]!.value }] };
}

/**
 * Answers requests while the turn keeps streaming, as an application does. After an uncertain receipt the runtime
 * refuses further work on the session, so `firstOnly` stops once OpenCode has closed the first request (`closed`) or
 * once its receipt is in (`receipt`).
 */
async function answered(replies: NonNullable<OpenCodeScriptedScenario['replies']>, firstOnly: false | 'closed' | 'receipt' = false,
  recording: OpenCodeRecording = 'native-turn') {
  const harness = await createOpenCodeHarness({ events: [recording], replies });
  try {
    const session = await harness.createSession();
    const execution = session.startTurn(openCodeTurn('Inspect the workspace and update notes'));
    const events: AgentEvent[] = [];
    const receipts: Promise<AgentRequestResolutionResult>[] = [];
    let first: string | undefined;
    const withdrawn = () => ofType(events, 'request.unavailable').some((event) => event.payload.requestId === first);
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type === 'request.opened' && (!firstOnly || first === undefined)) {
        first ??= output.event.payload.request.requestId;
        receipts.push(execution.resolveRequest({ resolution: answer(output.event.payload.request) }));
      }
      if (firstOnly === 'closed' && withdrawn()) break;
      if (firstOnly === 'receipt' && receipts.length > 0) {
        await receipts[0];
        break;
      }
    }
    return { receipts: (await Promise.all(receipts)).map((receipt) => receipt.status), withdrawn: withdrawn(), end: events.at(-1) };
  } finally {
    await harness.dispose();
  }
}

test('an answer OpenCode accepts while it holds the request is delivered, even when its own event arrives first', async () => {
  const result = await answered({ [FIRST]: 'echo_first' });
  assert.deepEqual(result.receipts, ['delivered', 'delivered', 'delivered']);
  assert.equal(result.withdrawn, false, 'OpenCode applying this answer does not withdraw the request');
  assert.equal(result.end?.type, 'turn.completed');
});

test('an answer OpenCode retired before it responded is delivery_uncertain, and the request closes as withdrawn', async () => {
  const result = await answered({ [FIRST]: 'retired_first' }, 'closed');
  assert.deepEqual(result.receipts, ['delivery_uncertain']);
  assert.equal(result.withdrawn, true);
});

test('an answer whose call got no response is delivery_uncertain, never rejected', async () => {
  const result = await answered({ [FIRST]: 'no_response' }, 'closed');
  assert.deepEqual(result.receipts, ['delivery_uncertain']);
  assert.equal(result.withdrawn, true, 'OpenCode settled it; the application\'s answer was never confirmed');
});

test('a question OpenCode settled with another answer while this one was in flight is delivery_uncertain', async () => {
  const result = await answered({ [QUESTION]: 'retired_first' }, 'receipt', 'todos-mcp-question-subagent');
  assert.deepEqual(result.receipts, ['delivery_uncertain']);
});

test('a request OpenCode retired, then answered 404, is delivery_uncertain, not rejected', async () => {
  assert.deepEqual((await answered({ [FIRST]: 'retired_404' }, 'receipt')).receipts, ['delivery_uncertain']);
});

test('an answer whose execution OpenCode ended, or whose session another client deleted, before responding is delivery_uncertain', async () => {
  assert.deepEqual((await answered({ [FIRST]: 'ended_first' }, 'receipt')).receipts, ['delivery_uncertain']);
  assert.deepEqual((await answered({ [FIRST]: 'deleted_first' }, 'receipt')).receipts, ['delivery_uncertain']);
});

test('an answer OpenCode answered 408 is delivery_uncertain: a timeout says nothing about what was applied', async () => {
  assert.deepEqual((await answered({ [FIRST]: 'timeout_408' }, 'receipt')).receipts, ['delivery_uncertain']);
});

test('a redirect never counts as OpenCode\'s answer: the 2xx came from another endpoint', async () => {
  assert.deepEqual((await answered({ [FIRST]: 'redirect' }, 'receipt')).receipts, ['delivery_uncertain']);
});

test('an answer whose own event OpenCode sent before ending the execution is delivered: OpenCode applied it first', async () => {
  assert.deepEqual((await answered({ [FIRST]: 'echo_then_ended' }, 'receipt')).receipts, ['delivered']);
});

test('a question whose own event, with this answer, arrives before the 204 is delivered', async () => {
  assert.deepEqual((await answered({ [QUESTION]: 'echo_first' }, 'receipt', 'todos-mcp-question-subagent')).receipts, ['delivered']);
});
