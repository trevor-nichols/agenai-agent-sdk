// ------------------------------------------------------------------------------------------------
//                mapperDisplayText.test.ts - Raw Grok display text at public mapping boundaries
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import {
  createGrokBuildAdapterHarness, grokBuildSessionContext, grokBuildTurnCommand,
} from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

test('Grok elicitation and plan text preserve whitespace and the reply keeps native keys', async (t) => {
  const question = '  Which line?\nChoose carefully.  ';
  const label = 'First line\nSecond line';
  const description = 'Option notes\n' + 'x'.repeat(1_100);
  const step = '  Prepare\nRun  ';
  const answer = Promise.withResolvers<unknown>();
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
    const { sessionId } = turn.prompt.params as { sessionId: string };
    turn.notify('session/update', { sessionId, update: {
      sessionUpdate: 'plan', entries: [{ content: step, priority: 'medium', status: 'pending' }],
    } });
    const response = await turn.request('_x.ai/ask_user_question', {
      sessionId, questions: [{ question, options: [{ label, description }] }],
    }, { acknowledge: false });
    answer.resolve(response.result);
    return done(turn);
  } } });
  t.after(harness.cleanup);
  const turn = await harness.startTurn(grokBuildTurnCommand());
  const displayed: unknown[] = [];
  for await (const output of turn.outputs) {
    if (output.kind !== 'event') continue;
    const { event } = output;
    if (event.type === 'turn.plan.updated') displayed.push(event.payload.steps.map(({ text }) => text));
    if (event.type !== 'request.opened' || event.payload.request.requestKind !== 'elicitation') continue;
    const { request } = event.payload;
    const field = request.fields[0];
    assert.equal(field?.kind, 'single_select');
    displayed.push([request.prompt, field.label, field.options[0]?.label, field.options[0]?.description]);
    assert.deepEqual(await turn.resolveRequest({ resolution: {
      requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
      answers: [{ fieldId: field.fieldId, kind: 'single_select', value: 'option-1' }],
    } }), { status: 'delivered' });
  }
  assert.deepEqual(displayed, [[step], [question, question, label, description]]);
  assert.deepEqual(await answer.promise, { outcome: 'accepted', answers: { [question]: [label] } });
});

test('Grok model and effort display text keeps interior line breaks throughout configuration', async (t) => {
  const modelDescription = 'Native model notes\n' + 'x'.repeat(1_100);
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    initialize: (recorded) => ({ ...recorded, _meta: { ...(recorded._meta as Record<string, never>), modelState: {
      currentModelId: 'multiline-model',
      availableModels: [{ modelId: 'multiline-model', name: 'First\nModel', description: modelDescription, _meta: {
        supportsReasoningEffort: true, reasoningEffort: 'high', reasoningEfforts: [{
          value: 'high', label: 'High\nEffort', description: 'Reasoning\nNotes',
        }],
      } }],
    } } }),
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  assert.equal(session.configuration.kind, 'selectable');
  const catalog = await session.configuration.listConfiguration();
  const option = (key: string, id: string) => {
    const field = catalog.fields.find(({ key: fieldKey }) => fieldKey === key);
    assert.equal(field?.fieldKind, 'single_select');
    const entry = field.options.find(({ optionId }) => optionId === id);
    return [entry?.label, entry?.description];
  };
  assert.deepEqual(option('model', 'multiline-model'), ['First\nModel', modelDescription]);
  assert.deepEqual(option('reasoning_effort', 'high'), ['High\nEffort', 'Reasoning\nNotes']);
});

test('Grok workspace discovery publishes multiline descriptions', async (t) => {
  const description = 'Read changes.\nReport the result.';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { onRequest({ method }) {
    return method === '_x.ai/skills/list' ? { result: { skills: [{
      name: 'review', description, path: join(harness.workspaceRoot, '.grok/skills/review/SKILL.md'), scope: 'local', enabled: true,
    }] } } : undefined;
  } } });
  t.after(harness.cleanup);
  const { environment } = await harness.instance;
  assert.equal(environment.kind, 'read');
  const snapshot = await environment.readEnvironment({
    environmentId: parseAgentEnvironmentId('multiline-environment'),
    configuration: grokBuildSessionContext().configuration,
    workingDirectory: harness.workspaceRoot,
    signal: new AbortController().signal,
  });
  assert.equal(snapshot.content.kind, 'available');
  assert.deepEqual(snapshot.content.catalog.content.map(({ name, summary }) => [name, summary]), [['review', description]]);
});
