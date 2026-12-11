// ------------------------------------------------------------------------------------------------
//                fifthDisplayReview.test.ts - Bounded elicitation and exact native reply text
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

test('Grok publishes a bounded punctuation-only choice and receives the exact selected text', async (t) => {
  const label = '?'.repeat(201);
  const question = 'Which punctuation?';
  const answers: unknown[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
    const answer = await turn.request('_x.ai/ask_user_question', { sessionId: GROK_BUILD_TEST_THREAD_ID,
      toolCallId: 'punctuation-menu', questions: [{ question, options: [{ label }] }],
    });
    answers.push(answer.result);
    return done(turn);
  } } });
  t.after(harness.cleanup);
  const execution = await harness.startTurn(grokBuildTurnCommand());
  const labels: string[] = [];
  for await (const output of execution.outputs) {
    if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
    const request = output.event.payload.request;
    assert.equal(request.requestKind, 'elicitation');
    const field = request.fields[0]!;
    assert.equal(field.kind, 'single_select');
    const choice = field.options[0]!;
    labels.push(choice.label);
    assert.deepEqual(await execution.resolveRequest({ resolution: { requestKind: 'elicitation',
      requestId: request.requestId, disposition: 'answered',
      answers: [{ fieldId: field.fieldId, kind: 'single_select', value: choice.value }],
    } }), { status: 'delivered' });
  }
  assert.deepEqual(labels, ['?'.repeat(200)]);
  assert.deepEqual(answers, [{ outcome: 'accepted', answers: { [question]: [label] } }]);
});
