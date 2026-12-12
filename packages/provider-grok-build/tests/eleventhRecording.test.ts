// ------------------------------------------------------------------------------------------------
//                eleventhRecording.test.ts - Grok replay parity under additive classifications
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';
import { readGrokBuildFixture, replayGrokBuildTurn, type GrokBuildJson, type GrokBuildRecordedStep } from '@agen-ai/provider-grok-build/testing';
import { createGrokBuildAdapterHarness, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';

function record(value: unknown): Record<string, GrokBuildJson> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, GrokBuildJson> : {};
}

async function replay(file: string, mutate?: (steps: readonly GrokBuildRecordedStep[]) => GrokBuildRecordedStep[]) {
  let cwd = '';
  const responses: Array<{ native: GrokBuildJson; menu: GrokBuildJson }> = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: {
      onPrompt(turn) {
        const fixture = readGrokBuildFixture<{ turn: GrokBuildRecordedStep[] }>(file, cwd);
        return replayGrokBuildTurn(turn, mutate ? mutate(fixture.turn) : fixture.turn, (request, answer) => {
          if (request.method === 'session/request_permission') {
            responses.push({ native: answer.result ?? null, menu: record(request.params).options ?? null });
          }
        });
      },
    },
  });
  cwd = harness.workspaceRoot;
  try {
    const execution = (await harness.createSession()).startTurn(grokBuildTurnCommand());
    const outputs: AgentProviderEventOutput[] = [];
    const answers: Promise<unknown>[] = [];
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      outputs.push(output);
      const event = output.event;
      if (event.type !== 'request.opened' || event.payload.request.requestKind !== 'approval') continue;
      const request = event.payload.request;
      const option = request.options.find(({ optionId }) => optionId === 'allow-once');
      assert.ok(option);
      answers.push(execution.resolveRequest({ resolution: {
        requestId: request.requestId, requestKind: 'approval', disposition: 'selected', optionId: option.optionId,
      } }));
    }
    assert.ok((await Promise.all(answers)).every((answer) => (answer as { status: string }).status === 'delivered'));
    return { outputs, responses, cwd };
  } finally {
    await harness.cleanup();
  }
}

function assertMenus(caseResult: Awaited<ReturnType<typeof replay>>) {
  const approvals = caseResult.outputs.flatMap(({ event }) => event.type === 'request.opened'
    && event.payload.request.requestKind === 'approval' ? [event.payload.request.options] : []);
  assert.deepEqual(approvals.map((options) => options.map(({ optionId, label }) => [optionId, label])),
    caseResult.responses.map(({ menu }) => (menu as GrokBuildJson[]).map((choice) => {
      const native = record(choice);
      return [native.optionId, native.name];
    })));
  assert.deepEqual(caseResult.responses.map(({ native }) => native),
    [{ outcome: { outcome: 'selected', optionId: 'allow-once' } }, { outcome: { outcome: 'selected', optionId: 'allow-once' } }]);
}

test('the recorded unknown tool kind preserves completed command details, all menus and the output', async () => {
  const file = 'v1.0.77/native-turn.json';
  const control = await replay(file);
  const command = control.outputs.find(({ event }) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
  assert.ok(command?.event.type === 'item.completed' && command.event.payload.itemKind === 'command_execution');
  const expected = command.event.payload.details;
  assert.deepEqual(expected, { commandSummary: 'ls', workingPath: '.', exitCode: 0 });
  assertMenus(control);
  const text = (outputs: AgentProviderEventOutput[]) => outputs.flatMap(({ event }) => event.type === 'content.delta'
    ? [[event.payload.streamKind, event.payload.delta]] : []);

  for (const startsGeneric of [false, true]) {
    const changed = await replay(file, (steps) => steps.map((step) => {
      if (!('notify' in step)) return step;
      const params = record(step.notify.params);
      const update = record(params.update);
      const target = startsGeneric ? update.sessionUpdate === 'tool_call' && update.title === 'run_terminal_command' : update.kind === 'execute';
      if (!target) return step;
      return { notify: { ...step.notify, params: { ...params, update: { ...update, kind: 'future_shell' } } } };
    }));
    assertMenus(changed);
    const item: AgentProviderEventOutput | undefined = changed.outputs.find(({ event }) => event.type === 'item.completed'
      && event.providerRefs?.itemId === command.event.providerRefs?.itemId);
    assert.ok(item?.event.type === 'item.completed');
    if (startsGeneric) {
      assert.equal(item.event.payload.itemKind, 'dynamic_tool_call');
      assert.deepEqual(record(item.evidence?.data).details, expected);
    } else {
      assert.equal(item.event.payload.itemKind, 'command_execution');
      assert.deepEqual(item.event.payload.details, expected);
    }
    assert.deepEqual(text(changed.outputs), text(control.outputs));
  }
});

test('an unknown vendor output discriminator preserves the recorded file creation and text', async () => {
  const file = 'v1.0.77/native-turn.json';
  const control = await replay(file);
  const changed = await replay(file, (steps) => steps.map((step) => {
    if (!('notify' in step)) return step;
    const params = record(step.notify.params);
    const update = record(params.update);
    const output = record(update.rawOutput);
    if (output.type !== 'SearchReplace') return step;
    return { notify: { ...step.notify, params: { ...params, update: { ...update, rawOutput: { ...output, type: 'FutureEdit' } } } } };
  }));
  assertMenus(changed);
  const observations = (outputs: AgentProviderEventOutput[]) => outputs.flatMap(({ event }) =>
    event.type === 'item.completed' || event.type === 'content.delta' ? [{ type: event.type, payload: event.payload }] : []);
  const normalized = (result: Awaited<ReturnType<typeof replay>>) =>
    JSON.stringify(observations(result.outputs)).replaceAll(result.cwd, '{{WORKSPACE}}');
  assert.equal(normalized(changed), normalized(control));
  assert.ok(changed.outputs.some(({ event }) => event.type === 'item.completed' && event.payload.itemKind === 'file_change'
    && event.payload.details?.changes.some(({ changeKind }) => changeKind === 'created')));
});

test('the recorded unregistered approval reaches the turn with every native option and its origin', async () => {
  const file = 'v1.0.77/subagent-permission.json';
  const control = await replay(file);
  const changed = await replay(file, (steps) => steps.map((step) => {
    if (!('notify' in step)) return step;
    const params = record(step.notify.params);
    const update = record(params.update);
    if (update.sessionUpdate !== 'subagent_spawned') return step;
    return { notify: { method: 'session/update', params: { ...params, update: { ...update, sessionUpdate: 'future_spawn' } } } };
  }));
  assertMenus(changed);
  assert.deepEqual(changed.responses, control.responses);
  const approvals = (values: AgentProviderEventOutput[]) => values.filter(({ event }) => event.type === 'request.opened').map(({ event }) => event.providerRefs);
  assert.deepEqual(approvals(changed.outputs), approvals(control.outputs));
  assert.notEqual(approvals(changed.outputs)[0]?.conversationId, approvals(changed.outputs)[1]?.conversationId);
  for (const { event } of changed.outputs) {
    if (event.type !== 'request.opened' || event.payload.request.requestKind !== 'approval') continue;
    const subject = event.payload.request.subject;
    if (subject.kind === 'plan') continue;
    const items = changed.outputs.map(({ event: item }) => item).filter((item) =>
      (item.type === 'item.started' || item.type === 'item.completed') && item.payload.itemId === subject.itemId);
    assert.equal(items.length, 2);
    for (const item of items) assert.equal(item.providerRefs?.conversationId, event.providerRefs?.conversationId);
  }
});

test('a generic tool retains observed command details through a status-only terminal update', async () => {
  const result = await replay('v1.0.77/native-turn.json', (steps) => {
    const command = steps.flatMap((step) => 'notify' in step ? [record(record(step.notify.params).update)] : [])
      .find((update) => update.title === 'run_terminal_command');
    const toolCallId = command?.toolCallId;
    assert.ok(typeof toolCallId === 'string');
    return steps.map((step) => {
      if (!('notify' in step)) return step;
      const params = record(step.notify.params);
      const update = record(params.update);
      if (update.toolCallId !== toolCallId) return step;
      let replacement: Record<string, GrokBuildJson>;
      if (update.sessionUpdate === 'tool_call') replacement = {
        sessionUpdate: 'tool_call', toolCallId, title: 'Future shell tool', kind: 'future_shell',
      };
      else if (update.status === 'completed') replacement = { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' };
      else replacement = { ...update, kind: 'future_shell', _meta: {} };
      return { notify: { ...step.notify, params: { ...params, update: replacement } } };
    });
  });
  assertMenus(result);
  const completed = result.outputs.find(({ event }) => event.type === 'item.completed' && event.payload.title === 'Execute `ls`');
  assert.ok(completed?.event.type === 'item.completed');
  assert.equal(completed.event.payload.itemKind, 'dynamic_tool_call');
  assert.deepEqual(record(completed.evidence?.data).details, { commandSummary: 'ls', workingPath: '.', exitCode: 0 });
});
