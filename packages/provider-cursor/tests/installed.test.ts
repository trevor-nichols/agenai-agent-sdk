// ------------------------------------------------------------------------------------------------
//                installed.test.ts - Local SDK platform and stream with an offline executor
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { SDKUserMessage } from '@cursor/sdk';
import { local, tern } from './support/installed.js';
import {
  parseAgentOperationId, parseAgentOperationInvocationId, parseAgentSessionId, parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import { collect, definition, events, fakeKey, selected, turn } from './support.js';

const nextTurn = { ...turn, turnId: parseAgentTurnId('turn:second') };
const review = {
  selection: { key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
    value: { fieldKind: 'single_select', optionId: 'enabled' } },
} as const;
const completed = (result: Awaited<ReturnType<typeof collect>>) =>
  events(result).flatMap((event) => event.type === 'turn.completed' ? [event.payload.outcome] : []);

test('Cursor keeps the creating handle through a rejected pre-first-turn configuration change', async (t) => {
  const app = await local(t, async (send) => send({ type: 'text-delta', text: 'offline' }));
  const session = await app.instance.adapter.createSession(app.input);
  if (session.configuration.kind !== 'selectable') throw new Error('missing configuration');
  const before = await session.configuration.applyConfigurationSelection(review);
  assert.equal(before.status, 'failed');
  assert.equal('error' in before && before.error?.code, 'cursor_configuration_initial_turn_required');
  assert.deepEqual(app.resumes, []);
  assert.deepEqual(completed(await collect(session.startTurn(turn).outputs)), ['completed']);
  assert.equal((await session.configuration.applyConfigurationSelection(review)).status, 'completed');
  assert.deepEqual(completed(await collect(session.startTurn(nextTurn).outputs)), ['completed']);
  assert.deepEqual(app.reviews, [undefined, true]);
  assert.deepEqual(app.resumes, [session.binding.conversationId]);
});

test('closing an unused native handle releases its initial run and permits resume', async (t) => {
  const app = await local(t, async (send) => send({ type: 'text-delta', text: 'resumed' }));
  const session = await app.instance.adapter.createSession(app.input);
  const id = session.binding.conversationId;
  const initial = await app.platform.listRuns(id);
  assert.deepEqual(initial.items.map(({ status }) => status), ['running']);
  await session.close({ reason: 'other' });
  assert.deepEqual((await app.platform.listRuns(id)).items.map(({ status }) => status), ['cancelled']);
  const resume = app.instance.adapter.resumption;
  if (resume.kind !== 'supported') throw new Error('missing resume');
  const resumed = await resume.resumeSession({ ...app.input, sessionId: parseAgentSessionId('resumed'), binding: session.binding });
  assert.deepEqual(completed(await collect(resumed.startTurn(turn).outputs)), ['completed']);
});

test('1,025 native assistant stream mirrors do not fill the fallback while the consumer drains', async (t) => {
  const app = await local(t, async (send) => {
    for (let index = 0; index < 1_025; index++) await send({ type: 'text-delta', text: 'x' });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = await collect(session.startTurn(turn).outputs);
  assert.deepEqual(completed(output), ['completed']);
  const text = events(output).flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []);
  assert.equal(text.join(''), 'x'.repeat(1_025));
});

test('URL images are rejected before dispatch because the local Cursor SDK requires bytes', async (t) => {
  const app = await local(t, async () => {});
  const image = { url: 'https://example.invalid/pixel.png', dimension: { width: 1, height: 1 } } satisfies NonNullable<SDKUserMessage['images']>[number];
  const native = await app.platform.createAgent({ apiKey: fakeKey, model: { id: 'auto' }, local: { cwd: app.input.workingDirectory } });
  try {
    await assert.rejects(native.send({ text: 'image', images: [image] }), /URL images are only supported for cloud/u);
  } finally {
    for (const run of (await app.platform.listRuns(native.agentId)).items) await run.cancel();
    await native[Symbol.asyncDispose]();
  }

  const images = app.instance.capabilities.input.images;
  assert.equal(images.kind, 'supported');
  if (images.kind === 'supported') assert.deepEqual(images.sourceKinds, ['base64', 'local_file']);
  const session = await app.instance.adapter.createSession(app.input);
  let dispatched = false;
  await assert.rejects(async () => collect(session.startTurn({ ...turn, onProviderExecutionStarted() { dispatched = true; }, parts: [
    ...turn.parts, { type: 'image', source: { type: 'url', url: image.url, mediaType: 'image/png', byteSize: 36, widthPixels: 1, heightPixels: 1 } },
  ] }).outputs));
  assert.equal(dispatched, false);
  assert.deepEqual(app.sent, []);
});

test('a native model catalog without Auto requires an explicit selection', async (t) => {
  const app = await local(t, async () => {}, [tern]);
  const readiness = await app.registry.checkReadiness(definition.instanceId);
  assert.equal(readiness.status, 'unavailable');
  assert.equal(readiness.reason?.code, 'cursor_model_required');
  assert.deepEqual((readiness.diagnostics.data as { modelOptions: string[] }).modelOptions, [tern.id]);
  const catalog = await app.instance.configuration!.listConfiguration();
  const chooser = catalog.fields.find(({ key }) => key === 'model');
  if (chooser?.fieldKind !== 'single_select') throw new Error('missing required selector');
  assert.deepEqual(chooser.options.map(({ optionId }) => optionId), ['cursor-default', tern.id]);
  assert.equal(chooser.currentValue, 'cursor-default');
  await assert.rejects(async () => app.instance.adapter.createSession(app.input), /Choose a model/u);
  assert.deepEqual(app.creations, []);

  const session = await app.instance.adapter.createSession({ ...app.input, configuration: {
    ...selected, selections: [{ key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: tern.id } }],
  } });
  if (session.configuration.kind !== 'selectable') throw new Error('missing configuration');
  const current = (await session.configuration.listConfiguration()).fields.find(({ key }) => key === 'model');
  assert.equal(current?.currentValue, tern.id);
  assert.deepEqual(completed(await collect(session.startTurn(turn).outputs)), ['completed']);
  assert.deepEqual(app.creations, [{ id: tern.id }]);
  assert.deepEqual(app.sent.map(({ model }) => model?.id), [tern.id]);
});

const shell = {
  type: 'shell', args: { command: 'echo nested' },
  result: { status: 'success', value: { exitCode: 0, signal: '', stdout: 'nested\n', stderr: '', executionTime: 12 } },
} as const;
const task = { description: 'Inspect child', prompt: 'Read the offline fixture.' };
const childFinished = { status: 'success', value: {
  isBackground: false, backgroundReason: 'unspecified', agentId: 'child-1', resultSuffix: 'done',
} } as const;
const taskCall = { callId: 'task-1', modelCallId: 'main' };
const linkedTask = { ...task, agentId: 'child-1' };

test('a native Task snapshot reconciles both sides of a checkpoint retry', async (t) => {
  const before = 'Before reconnect. ';
  const after = 'After reconnect.';
  const app = await local(t, async (send, connection) => {
    await send({ ...taskCall, type: 'tool-call-started', toolCall: { type: 'task', args: linkedTask } });
    await send({ ...taskCall, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: before } });
    connection({ state: 'reconnecting', attempt: 2 });
    connection({ state: 'connected' });
    await send({ ...taskCall, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: after } });
    await send({ ...taskCall, type: 'tool-call-completed', toolCall: { type: 'task', args: linkedTask,
      result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified',
        agentId: 'child-1', conversationSteps: [{ assistantMessage: { text: before + after } }],
      } },
    } });
    await send({ type: 'text-delta', text: 'Parent text.' });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const text = output.filter((event) => event.type === 'content.delta');
  assert.deepEqual(text.map(({ providerRefs, payload }) => [providerRefs?.conversationId, payload.delta]), [
    ['child-1', before], ['child-1', after], [undefined, 'Parent text.'],
  ]);
  assert.equal(text[0]?.payload.itemId, text[1]?.payload.itemId);
  assert.equal(output.findLast((event) => event.type === 'collaboration.updated')?.payload.node.progress, before + after);
  assert.equal(output.at(-1)?.type, 'turn.completed');
});

test('an unfinished parent item stays open until the native retry outcome', async (t) => {
  let cases = 0;
  for (const type of ['text-delta', 'thinking-delta'] as const) {
    const app = await local(t, async (send, connection) => {
      await send({ type, text: 'Unfinished parent output.' });
      connection({ state: 'reconnecting', attempt: 2 });
      throw new Error('Native replacement attempt failed.');
    });
    const session = await app.instance.adapter.createSession(app.input);
    const frames = await collect(session.startTurn(turn).outputs);
    const output = events(frames);
    const item = output.find((event) => event.type === 'item.started' &&
      event.payload.itemKind === (type === 'text-delta' ? 'assistant_message' : 'reasoning'));
    assert(item?.type === 'item.started');
    const outcomes = output.flatMap((event) => event.type === 'item.completed' && event.payload.itemId === item.payload.itemId
      ? [event.payload.status] : []);
    assert.deepEqual(outcomes, ['failed']);
    assert(output.findIndex((event) => event.type === 'runtime.retrying') <
      output.findIndex((event) => event.type === 'item.completed' && event.payload.itemId === item.payload.itemId));
    assert.deepEqual(completed(frames), ['failed']);
    cases++;
  }
  assert.equal(cases, 2);
});

test('a divergent native Task suffix publishes whole at the first final copy', async (t) => {
  const app = await local(t, async (send) => {
    await send({ ...taskCall, type: 'partial-tool-call', toolCall: {
      type: 'task', args: linkedTask, result: { ...childFinished, value: { ...childFinished.value, resultSuffix: 'Preview.' } },
    } });
    await send({ type: 'text-delta', text: 'Parent before.' });
    await send({ ...taskCall, type: 'tool-call-completed', toolCall: {
      type: 'task', args: linkedTask, result: { ...childFinished, value: { ...childFinished.value, resultSuffix: 'Final child result.' } },
    } });
    await send({ type: 'text-delta', text: 'Parent after.' });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  assert.deepEqual(output.flatMap((event) => event.type === 'content.delta'
    ? [[event.providerRefs?.conversationId, event.payload.delta]] : []), [
    ['child-1', 'Preview.'], [undefined, 'Parent before.'], ['child-1', 'Final child result.'], [undefined, 'Parent after.'],
  ]);
  assert.equal(output.findLast((event) => event.type === 'collaboration.updated')?.payload.node.outcome?.kind, 'completed');
});

test('a shorter first final Task suffix that the stream already published adds nothing', async (t) => {
  const suffix = (resultSuffix: string) => ({ type: 'task', args: linkedTask,
    result: { ...childFinished, value: { ...childFinished.value, resultSuffix } } }) as const;
  const app = await local(t, async (send) => {
    await send({ ...taskCall, type: 'partial-tool-call', toolCall: suffix('Child result') });
    await send({ ...taskCall, type: 'partial-tool-call', toolCall: suffix('Child result, complete.') });
    await send({ ...taskCall, type: 'tool-call-completed', toolCall: suffix('Child result') });
    await send({ type: 'text-delta', text: 'Parent after.' });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  assert.deepEqual(output.flatMap((event) => event.type === 'content.delta'
    ? [[event.providerRefs?.conversationId, event.payload.delta]] : []), [
    ['child-1', 'Child result'], ['child-1', ', complete.'], [undefined, 'Parent after.'],
  ]);
});

test('a suffix-only native Task result publishes before the parent continues', async (t) => {
  const app = await local(t, async (send) => {
    await send({ type: 'tool-call-completed', callId: 'task-1', modelCallId: 'main', toolCall: {
      type: 'task', args: task, result: { ...childFinished, value: { ...childFinished.value, resultSuffix: 'child suffix.' } },
    } });
    await send({ type: 'text-delta', text: 'parent answer.' });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = await collect(session.startTurn(turn).outputs);
  assert.deepEqual(events(output).flatMap((event) => event.type === 'content.delta'
    ? [[event.providerRefs?.conversationId, event.payload.delta]] : []), [
    ['child-1', 'child suffix.'], [undefined, 'parent answer.'],
  ]);
  assert.deepEqual(completed(output), ['completed']);
});

test('Cursor attributes nested shell output to its child conversation', async (t) => {
  const app = await local(t, async (send) => {
    await send({ type: 'tool-call-started', callId: 'task-1', modelCallId: 'main', toolCall: { type: 'task', args: { ...task, agentId: 'child-1' } } });
    await send({ type: 'tool-call-delta', callId: 'task-1', modelCallId: 'main', taskUpdate: {
      type: 'tool-call-completed', callId: 'shell-1', modelCallId: 'child', toolCall: shell,
    } });
    await send({ type: 'tool-call-completed', callId: 'task-1', modelCallId: 'main', toolCall: { type: 'task', args: task, result: childFinished } });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const observations = events(await collect(session.startTurn(turn).outputs));
  const shellItem = observations.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
  assert.equal(shellItem?.type, 'item.completed');
  if (shellItem?.type !== 'item.completed' || shellItem.payload.itemKind !== 'command_execution') throw new Error('missing nested shell');
  assert.equal(shellItem.providerRefs?.conversationId, 'child-1');
  assert.deepEqual(shellItem.payload.details, { commandSummary: 'echo nested', exitCode: 0, durationMs: 12 });
  const stdout = observations.flatMap((event) => event.type === 'content.delta' && event.payload.itemId === shellItem.payload.itemId
    ? [[event.payload.delta, event.providerRefs?.conversationId]] : []);
  assert.deepEqual(stdout, [['nested\n', 'child-1']]);
});

test('late native child IDs settle the resumed execution and a finished parent leaves background outcomes unknown', async (t) => {
  const app = await local(t, async (send) => {
    for (const callId of ['task-1', 'task-2']) {
      await send({ type: 'tool-call-started', callId, modelCallId: 'main', toolCall: { type: 'task', args: task } });
      await send({ type: 'tool-call-completed', callId, modelCallId: 'main', toolCall: { type: 'task', args: task, result: childFinished } });
    }
    await send({ type: 'tool-call-completed', callId: 'task-3', modelCallId: 'main', toolCall: { type: 'task',
      args: { ...task, agentId: 'child-background' }, result: { status: 'success', value: {
        ...childFinished.value, isBackground: true, agentId: 'child-background',
      } } } });
    await send({ type: 'turn-ended' });
    await send({ type: 'text-delta', text: 'background follow-up' });
    await send({ type: 'turn-ended' });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const result = await collect(session.startTurn(turn).outputs);
  assert.deepEqual(completed(result), ['completed']);
  const statuses = new Map<string, string[]>();
  for (const event of events(result)) {
    if (event.type !== 'collaboration.updated') continue;
    const { collaborationId, status } = event.payload.node;
    const history = statuses.get(collaborationId) ?? [];
    if (history.at(-1) !== status) history.push(status);
    statuses.set(collaborationId, history);
  }
  assert.deepEqual([...statuses.values()], [['running', 'completed'], ['running', 'completed'], ['running', 'waiting']]);
  assert.deepEqual(events(result).flatMap((event) =>
    event.type === 'collaboration.updated' && event.payload.node.outcome ? [event.providerRefs?.conversationId] : []), ['child-1', 'child-1']);
  assert.deepEqual(events(result).flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []),
    ['cursor_subagent_outcome_unknown']);
});

test('native todo snapshots preserve 17 steps, 1,001 characters and an empty step, then clear the plan', async (t) => {
  const todos = Array.from({ length: 17 }, (_, index) => ({ content: index === 0 ? 'x'.repeat(1_001) : index === 1 ? '' : `step ${index}`, status: 'pending' as const }));
  const app = await local(t, async (send) => {
    for (const [index, items] of [todos, []].entries()) {
      await send({ type: 'tool-call-completed', callId: `todo-${index}`, modelCallId: 'main',
        toolCall: { type: 'updateTodos', args: { todos: items }, result: { status: 'success', value: { todos: items, totalCount: items.length } } } });
    }
  });
  const session = await app.instance.adapter.createSession(app.input);
  const changed = events(await collect(session.startTurn(turn).outputs)).flatMap((event) =>
    event.type === 'turn.plan.updated' ? [event.payload.steps.map(({ text, status }) => ({ content: text, status }))] : []);
  assert.deepEqual(changed, [todos, []]);
});

test('native archive, unarchive and delete mutate the local saved conversation', async (t) => {
  const app = await local(t, async () => {});
  const session = await app.instance.adapter.createSession(app.input);
  const operations = session.operations;
  if (operations.kind !== 'supported') throw new Error('missing operations');
  assert.equal((await operations.listOperations()).operations.find(({ operationId }) => operationId === 'cursor-delete')?.confirmation, 'required');
  for (const [action, archived] of [['archive', true], ['unarchive', false], ['delete', undefined]] as const) {
    assert.equal((await operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId(action), operationId: parseAgentOperationId(`cursor-${action}`), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId(`turn:${action}`),
    })).status, 'completed');
    if (archived === undefined) await assert.rejects(app.platform.getAgent(session.binding.conversationId));
    else assert.equal((await app.platform.getAgent(session.binding.conversationId)).archived === true, archived);
  }
});
