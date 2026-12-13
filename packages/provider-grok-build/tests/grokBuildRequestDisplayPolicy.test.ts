// ------------------------------------------------------------------------------------------------
//                grokBuildRequestDisplayPolicy.test.ts - Grok's prompts, questions and plan reviews for members
// ------------------------------------------------------------------------------------------------

import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done, drain, select } from './support/grokBuildRequestTestSupport.js';
import type { GrokBuildPeerMessage, GrokBuildPeerTurn } from '@agen-ai/provider-grok-build/testing';

const USER_INFO_URL = 'https://deploy:hunter2-pass@internal.example.com/build.tar.gz';
const SIGNED_URL = 'https://bucket.s3.amazonaws.com/report.csv?X-Amz-Expires=300&X-Amz-Signature=5f1c0a9e7d3b';
/** A signed query outside an http(s) URL, which the shared redactor leaves in place. */
const SIGNED_QUERY = 'cdn.example.com/file.bin?sv=2024&sig=9a8b7c6d5e';
const XAI_KEY = 'xai-Q1w2E3r4T5y6U7i8';
const leaked = (events: readonly AgentEvent[]) =>
  ['hunter2-pass', '5f1c0a9e7d3b', '9a8b7c6d5e', XAI_KEY].filter((secret) => JSON.stringify(events).includes(secret));
const ask = (turn: GrokBuildPeerTurn, toolCallId: string, question: string, labels: readonly string[]) =>
  turn.request('_x.ai/ask_user_question', {
    sessionId: GROK_BUILD_TEST_THREAD_ID, toolCallId, mode: 'default',
    questions: [{ question, multiSelect: false, options: labels.map((label) => ({ label })) }],
  });

test('a Grok question and prompt carrying credentials reach the member without them, and Grok gets its own text, labels and option ids', async () => {
  const question = `Which mirror should I use, ${USER_INFO_URL} or the bucket?`;
  const answers: GrokBuildPeerMessage[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() },
    script: {
      async onPrompt(turn) {
        const sessionId = GROK_BUILD_TEST_THREAD_ID;
        answers.push(await turn.request('_x.ai/ask_user_question', { sessionId, toolCallId: 'call-question', mode: 'default', questions: [{
          question, multiSelect: false, options: [
            { label: `Mirror ${USER_INFO_URL}`, description: `Authenticates with ${XAI_KEY}` },
            { label: `Bucket ${SIGNED_URL}`, description: `Also at ${SIGNED_QUERY}` },
            { label: 'Neither' },
          ],
        }] }));
        const toolCall = { toolCallId: 'call-fetch', kind: 'fetch', title: `Fetch ${SIGNED_QUERY}`, rawInput: { url: SIGNED_QUERY },
          _meta: { 'x.ai/tool': { version: 1, name: 'web_fetch', kind: 'fetch', namespace: 'grok_build' }, 'x.ai/requestingSessionId': sessionId } };
        answers.push(await turn.request('session/request_permission', { sessionId, toolCall, options: [
          { optionId: XAI_KEY, name: `Always allow ${USER_INFO_URL}`, kind: 'allow_always' },
          { optionId: 'allow-once', name: `Yes, with ${XAI_KEY}`, kind: 'allow_once' },
          { optionId: 'reject-once', name: 'No', kind: 'reject_once' },
        ] }));
        return done(turn);
      },
    },
  });
  try {
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), (request) => request.requestKind === 'approval'
      ? select(request, 'option-1')
      : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
          answers: [{ fieldId: 'question-1' as never, kind: 'single_select', value: 'option-1' }] });
    assert.deepEqual(leaked(events), []);
    const [elicitation, approval] = events.flatMap((event) => event.type === 'request.opened' ? [event.payload.request] : []);
    assert.ok(elicitation?.requestKind === 'elicitation' && approval?.requestKind === 'approval');
    assert.equal(elicitation.prompt, 'Which mirror should I use, [redacted-url] or the bucket?');
    assert.deepEqual(elicitation.fields, [{
      fieldId: 'question-1', label: 'Which mirror should I use, [redacted-url] or the bucket?', required: true, sensitivity: 'ordinary',
      kind: 'single_select', allowOther: true, options: [
        { value: 'option-1', label: 'Mirror [redacted-url]', description: 'Authenticates with [redacted]' },
        { value: 'option-2', label: 'Bucket [redacted-url]' },
        { value: 'option-3', label: 'Neither' },
      ],
    }]);
    assert.deepEqual([approval.prompt, approval.subject.title], ['Grok asks for permission.', '[REDACTED]']);
    assert.deepEqual(approval.options.map((option) => [option.optionId, option.label,
      option.consequence.kind === 'provider_managed_remembrance' ? option.consequence.explanation : option.consequence.kind]), [
      ['option-1', 'Always allow [redacted-url]', 'Grok remembers this answer itself: Always allow [redacted-url]'],
      ['allow-once', 'Yes, with [redacted]', 'scoped'],
      ['reject-once', 'No', 'scoped'],
    ]);
    assert.deepEqual(answers.map((answer) => answer.result), [
      { outcome: 'accepted', answers: { [question]: [`Mirror ${USER_INFO_URL}`] } },
      { outcome: { outcome: 'selected', optionId: XAI_KEY } },
    ]);
  } finally {
    await harness.cleanup();
  }
});

test('a Grok question whose text or choices cannot be shown without a credential gets Grok\'s own cancel', async () => {
  const answers: GrokBuildPeerMessage[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() },
    script: {
      async onPrompt(turn) {
        answers.push(
          await ask(turn, 'call-key', XAI_KEY, ['Yes', 'No']),
          await ask(turn, 'call-signed', `Download ${SIGNED_QUERY} now?`, ['Yes', 'No']),
          await ask(turn, 'call-bare-url', 'Which mirror?', [USER_INFO_URL, 'None']),
          await ask(turn, 'call-indistinct', 'Which mirror?', [`Use ${USER_INFO_URL}`, `Use ${SIGNED_URL}`]),
          await ask(turn, 'call-plain', 'Which mirror?', ['Primary', 'None']),
        );
        return done(turn);
      },
    },
  });
  try {
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), (request) => ({
      requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
      answers: [{ fieldId: 'question-1' as never, kind: 'single_select', value: 'option-1' }],
    }));
    assert.deepEqual(leaked(events), []);
    assert.deepEqual(events.flatMap((event) => event.type === 'request.opened' ? [event.payload.request.prompt] : []), ['Which mirror?']);
    assert.deepEqual(answers.map((answer) => answer.result), [
      ...Array.from({ length: 4 }, () => ({ outcome: 'cancelled' })),
      { outcome: 'accepted', answers: { 'Which mirror?': ['Primary'] } },
    ]);
  } finally {
    await harness.cleanup();
  }
});

