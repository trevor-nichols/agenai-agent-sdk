// ------------------------------------------------------------------------------------------------
//                rawText.test.ts - Grok display text is optional policy input
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done, drain, grokAnswers } from './support/grokBuildRequestTestSupport.js';

test('the default display preserves unchecked Grok text and exact native answer IDs', async (t) => {
  const url = 'https://test:fake-proof-secret@fixture.example/source';
  const title = `Execute ${url}`;
  const question = `Use ${url}?`;
  const optionId = 'xai-Q1w2E3r4T5y6U7i8';
  const optionLabel = `Use ${url}`;
  const step = `Review ${url}`;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) {
      const sessionId = GROK_BUILD_TEST_THREAD_ID;
      const tool = {
        toolCallId: 'shell', title, kind: 'execute', rawInput: { command: `curl ${url}` },
        _meta: { 'x.ai/tool': { name: 'run_terminal_command', kind: 'execute', namespace: 'grok_build' } },
      };
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', ...tool } });
      await turn.request('session/request_permission', { sessionId, toolCall: tool, options: [
        { optionId, kind: 'allow_once', name: optionLabel },
      ] });
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'plan', entries: [
        { content: step, status: 'pending', priority: 'high' },
      ] } });
      await turn.request('_x.ai/ask_user_question', { sessionId, toolCallId: 'question', mode: 'default', questions: [{
        question, multiSelect: false, options: [{ label: optionLabel }, { label: 'Skip' }],
      }] });
      return done(turn);
    },
  } });
  t.after(harness.cleanup);
  const events = await drain(await harness.startTurn(grokBuildTurnCommand()), (request) => {
    if (request.requestKind === 'approval') {
      assert.deepEqual(request.options.map((option) => [option.optionId, option.label]), [[optionId, optionLabel]]);
      return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[0]!.optionId };
    }
    const field = request.fields[0];
    assert.ok(field?.kind === 'single_select');
    assert.equal(field.label, question);
    assert.deepEqual(field.options.map((option) => option.label), [optionLabel, 'Skip']);
    return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: [{
      kind: 'single_select', fieldId: field.fieldId, value: field.options[0]!.value,
    }] };
  });
  assert.deepEqual(events.flatMap((event) => event.type === 'item.started' && event.payload.itemKind === 'command_execution'
    ? [[event.payload.title, event.payload.details?.commandSummary]] : []), [[title, `curl ${url}`]]);
  assert.deepEqual(events.flatMap((event) => event.type === 'turn.plan.updated' ? event.payload.steps.map(({ text }) => text) : []), [step]);
  assert.deepEqual(grokAnswers(harness.peer.received), [
    { outcome: { outcome: 'selected', optionId } },
    { outcome: 'accepted', answers: { [question]: [optionLabel] } },
  ]);
});

test('identical Grok deltas reuse the stateful display policy result throughout an instance', async (t) => {
  let mapped = 0;
  const text = 'Repeat this native delta.';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    displayPolicy(value, input) {
      if (input.kind === 'display' && value === text) return `[${++mapped}] ${value}`;
      return value;
    },
  }, script: { async onPrompt(turn) {
    const sessionId = (turn.prompt.params as { sessionId: string }).sessionId;
    for (const _ of [0, 1]) turn.notify('session/update', { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
    } });
    return { stopReason: 'end_turn' };
  } } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  const outputs = await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs);
  const deltas = outputs.flatMap((entry) => entry.kind === 'event' && entry.event.type === 'content.delta' ? [entry.event.payload.delta] : []);
  assert.deepEqual(deltas, [`[1] ${text}`, `[1] ${text}`]);
  assert.equal(mapped, 1);
});
