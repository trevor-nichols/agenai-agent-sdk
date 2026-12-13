// ------------------------------------------------------------------------------------------------
//                roundEightParity.test.ts - Native Codex wire regressions through the public driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { withPlantingInstance, type PlantingInstanceInput } from './support/displayPlanting.js';
import { playTurn } from './support/plantedTurns.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import { CHILD, at, childDelta, childMessage, eventsOf, exitAfter, playStarts, receipt } from './support/turnStartScript.js';

const NATIVE_TURN = 'native-round-eight';

function normal(messages: (thread: string) => ReturnType<typeof at>[]) {
  return playStarts([({ id, threadId }) => [
    receipt(id, NATIVE_TURN), turnStarted(threadId, NATIVE_TURN), ...messages(threadId), turnCompleted(threadId, NATIVE_TURN),
  ]]).then(([turn]) => {
    assert.equal(turn!.error, undefined);
    return eventsOf(turn!);
  });
}

function content(events: readonly AgentEvent[], id: string): string[] {
  return events.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.itemId === id ? [event.payload.delta] : []);
}

test('a lost turn/start receipt replays the observed start and text before settling the open item', async () => {
  const [turn] = await playStarts([({ threadId, codex }) => exitAfter(codex, [
    turnStarted(threadId, NATIVE_TURN),
    at(threadId, NATIVE_TURN, 'item/started', { item: { id: 'before-receipt', type: 'agentMessage', text: '' } }),
    at(threadId, NATIVE_TURN, 'item/agentMessage/delta', { itemId: 'before-receipt', delta: 'before exit\n' }),
  ])]);
  assert.ok(turn!.error);
  const events = eventsOf(turn!);
  assert.equal(events[0]?.type, 'turn.started');
  assert.equal(events[0]?.providerRefs?.turnId, NATIVE_TURN);
  assert.deepEqual(content(events, 'before-receipt'), ['before exit\n']);
  assert.deepEqual(events.flatMap((event) => event.type === 'item.completed' ? [event.payload.status] : []), ['failed']);
});

test('strict Guardian interruption publishes its warning and native error, then cancels the turn', async () => {
  const [turn] = await playStarts([({ id, threadId }) => [
    receipt(id, NATIVE_TURN), turnStarted(threadId, NATIVE_TURN),
    { method: 'guardianWarning', params: { threadId, message: 'Strict review denied the call.' } },
    { method: 'turn/completed', params: { threadId, turn: {
      id: NATIVE_TURN, status: 'interrupted', error: { message: 'Too many automatic execution approval denials', codexErrorInfo: 'tooManyDenials', additionalDetails: null },
    } } },
  ]]);
  assert.equal(turn!.error, undefined);
  const events = eventsOf(turn!);
  assert.deepEqual(events.filter(({ type }) => type === 'runtime.warning' || type === 'runtime.error' || type === 'turn.completed')
    .map((event) => event.type === 'turn.completed' ? event.payload.outcome
      : event.type === 'runtime.error' ? event.payload.error.message
        : event.type === 'runtime.warning' ? event.payload.code : ''), [
    'codex_guardian_warning', 'Too many automatic execution approval denials', 'canceled',
  ]);
});

test('patchUpdated publishes its kind and exact native diff before the turn settles the open patch', async () => {
  const events = await normal((thread) => [
    at(thread, NATIVE_TURN, 'item/fileChange/patchUpdated', {
      itemId: 'patch', changes: [{ path: 'live.txt', kind: { type: 'add' }, diff: 'live line\n' }],
    }),
    at(thread, NATIVE_TURN, 'item/agentMessage/delta', { itemId: 'other', delta: 'next' }),
  ]);
  const patch = events.filter((event) => event.providerRefs?.itemId === 'patch');
  assert.deepEqual(patch.map(({ type }) => type), ['item.updated', 'content.delta', 'item.completed']);
  assert.deepEqual(content(events, 'patch'), ['live line\n']);
  for (const event of patch) {
    if ((event.type === 'item.updated' || event.type === 'item.completed') && event.payload.itemKind === 'file_change') {
      assert.deepEqual(event.payload.details?.changes, [{ path: 'live.txt', changeKind: 'created' }]);
    }
  }
  assert.ok(events.indexOf(patch[1]!) < events.findIndex((event) => event.providerRefs?.itemId === 'other'));
});

const divergentCases = [
  { id: 'plan', method: 'item/plan/delta', chunks: ['Run tests.'], item: { type: 'plan', text: 'Run all unit tests before release.' }, streamKind: 'plan_text', final: 'Run all unit tests before release.' },
  {
    id: 'command', method: 'item/commandExecution/outputDelta', chunks: ['stderr\n', 'stdout\n'],
    item: { type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: 'stdout\nretained stdout tail\nstderr\n' },
    streamKind: 'command_output', final: 'stdout\nretained stdout tail\nstderr\n',
  },
] as const;

for (const { id, method, chunks, item, streamKind, final } of divergentCases) {
  test(`divergent ${id} restores the whole authoritative final value beside the exact streamed output`, async () => {
    const events = await normal((thread) => [
      ...chunks.map((delta) => at(thread, NATIVE_TURN, method, { itemId: id, delta })),
      at(thread, NATIVE_TURN, 'item/completed', { item: { id, ...item } }),
    ]);
    assert.deepEqual(content(events, id), chunks);
    assert.deepEqual(events.flatMap((event) => event.type === 'item.completed' ? [event.payload.finalContent] : []), [[{ streamKind, chunkIndex: 0, text: final }]]);
  });
}

test('an extending final plan continues the stream by its exact suffix only', async () => {
  const events = await normal((thread) => [
    at(thread, NATIVE_TURN, 'item/plan/delta', { itemId: 'plan', delta: 'First.\n' }),
    at(thread, NATIVE_TURN, 'item/completed', { item: { id: 'plan', type: 'plan', text: 'First.\n  Second.\n' } }),
  ]);
  assert.deepEqual(content(events, 'plan'), ['First.\n', '  Second.\n']);
  assert.deepEqual(events.flatMap((event) => event.type === 'item.completed' ? [event.payload.finalContent] : []), [undefined]);
});

const spawn = (thread: string, state: string) => at(thread, NATIVE_TURN, 'item/completed', { item: {
  type: 'collabAgentToolCall', id: `spawn-${state}`, tool: 'spawnAgent', status: 'completed',
  senderThreadId: thread, receiverThreadIds: [CHILD], agentsStates: { [CHILD]: { status: state, message: null } },
} });

for (const relationship of ['arrives', 'never arrives']) {
  test(`early child chunks retain their own references when the spawn receipt ${relationship}`, async () => {
    const events = await normal((thread) => [
      childMessage('item/started', ''), childDelta('child  '), childDelta('chunk\n'),
      ...(relationship === 'arrives' ? [spawn(thread, 'running')] : []),
      at(thread, NATIVE_TURN, 'item/agentMessage/delta', { itemId: 'parent', delta: 'parent' }),
    ]);
    const child = events.filter((event) => event.type === 'content.delta' && event.providerRefs?.conversationId === CHILD);
    assert.deepEqual(child.map((event) => event.type === 'content.delta' && event.payload.delta), ['child  ', 'chunk\n']);
    assert.ok(child.every((event) => event.providerRefs?.turnId === 'turn-child-start'));
    if (relationship === 'never arrives') {
      assert.equal(events.some((event) => event.type === 'item.completed' && event.providerRefs?.conversationId === CHILD), false);
      assert.ok(events.some((event) => event.type === 'provider.diagnostic' && event.payload.code === 'codex_subagent_item_open'
        && event.providerRefs?.conversationId === CHILD));
    }
  });
}

test('a follow-up on a settled child has its own running collaboration node', async () => {
  const events = await normal((thread) => [
    spawn(thread, 'completed'),
    at(thread, NATIVE_TURN, 'item/completed', { item: { id: 'follow-up', type: 'subAgentActivity', agentThreadId: CHILD, kind: 'interacted' } }),
    turnStarted(CHILD, 'child-follow-up'),
    at(CHILD, 'child-follow-up', 'item/agentMessage/delta', { itemId: 'follow-up-message', delta: 'Following up.' }),
  ]);
  const nodes = events.flatMap((event) => event.type === 'collaboration.updated' ? [event] : []);
  const initial = nodes.find(({ payload }) => payload.node.status === 'completed');
  const successor = nodes.find(({ payload, providerRefs }) => payload.node.status === 'running' && providerRefs?.turnId === 'child-follow-up');
  assert.ok(initial);
  assert.ok(successor);
  assert.notEqual(successor.payload.node.collaborationId, initial.payload.node.collaborationId);
  assert.deepEqual(initial.payload.node.outcome, { kind: 'completed' });
  assert.ok(events.indexOf(successor) < events.findIndex((event) => event.providerRefs?.itemId === 'follow-up-message'));
});

test('undeclared warning and item references are diagnosed and ignored', async () => {
  await withPlantingInstance({ react(message) {
    if (!('id' in message && 'method' in message) || message.method !== 'turn/start') return undefined;
    const threadId = String((message.params as CodexJsonObject).threadId);
    const additive = 'a'.repeat(161);
    return [
      receipt(message.id, NATIVE_TURN), turnStarted(threadId, NATIVE_TURN),
      { method: 'warning', params: { threadId, itemId: additive, turnId: additive, message: 'Thread warning' } },
      at(threadId, NATIVE_TURN, 'item/completed', { itemId: additive, item: { type: 'agentMessage', id: 'declared', text: 'Native id' } }),
      turnCompleted(threadId, NATIVE_TURN),
    ];
  } }, async (instance) => {
    const result = await playTurn(instance, 'planted');
    assert.equal(result.failure, undefined);
    const warning = result.events.find((event) => event.type === 'runtime.warning');
    assert.deepEqual(warning?.providerRefs, { conversationId: result.events[0]?.providerRefs?.conversationId });
    assert.deepEqual(content(result.events, 'declared'), ['Native id']);
    const ignored = instance.callbacks.filter((diagnostic): diagnostic is { reasonCode: string; fieldPath: readonly string[] } =>
      typeof diagnostic === 'object' && diagnostic !== null && 'reasonCode' in diagnostic
      && diagnostic.reasonCode === 'codex_app_server_field_ignored');
    assert.deepEqual(ignored.map(({ fieldPath }) => fieldPath), [
      ['warning', 'params', 'itemId'], ['warning', 'params', 'turnId'], ['item/completed', 'params', 'itemId'],
    ]);
  });
});

test('an initially unknown item completes with the same identity, known kind and native details', async () => {
  const events = await normal((thread) => [
    at(thread, NATIVE_TURN, 'item/started', { item: { id: 'new-item', type: 'futureCommand' } }),
    at(thread, NATIVE_TURN, 'item/completed', { item: { id: 'new-item', type: 'commandExecution', command: 'printf ok', status: 'completed', exitCode: 0, durationMs: 6 } }),
  ]);
  const before = events.find((event) => event.type === 'item.started');
  const after = events.find((event) => event.type === 'item.completed');
  assert.equal(before?.payload.itemKind, 'unknown');
  assert.equal(after?.payload.itemId, before?.payload.itemId);
  assert.equal(after?.payload.itemKind, 'command_execution');
  assert.equal(after?.payload.status, 'completed');
  if (after?.payload.itemKind === 'command_execution') assert.deepEqual(after.payload.details, { commandSummary: 'printf ok', exitCode: 0, durationMs: 6 });
});

test('Codex surfaces the deployed safety buffering notice and keeps the terminal outcome', async () => {
  const events = await normal((thread) => [
    at(thread, NATIVE_TURN, 'model/safetyBuffering/updated', { model: 'requested', fasterModel: null, reasons: [], useCases: [], showBufferingUi: true }),
    at(thread, NATIVE_TURN, 'model/safetyBuffering/updated', { model: 'requested', fasterModel: null, reasons: [], useCases: [], showBufferingUi: false }),
  ]);
  assert.deepEqual(events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []), ['codex_model_safety_buffering']);
  assert.equal(events.find((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
});

test('remote-control and realtime failures publish as warnings while normal connection states stay quiet', async () => {
  const events = await normal((thread): ReturnType<typeof at>[] => [
    { method: 'remoteControl/status/changed', params: { status: 'connected', installationId: 'install', serverName: 'codex' } },
    { method: 'remoteControl/status/changed', params: { status: 'errored', installationId: 'install', serverName: 'codex' } },
    { method: 'thread/realtime/error', params: { threadId: thread, message: 'Realtime connection failed.' } },
  ]);
  assert.deepEqual(events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []), [
    'codex_remote_control_error', 'codex_realtime_error',
  ]);
  assert.equal(events.find((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
});

async function credentialPublication(input: PlantingInstanceInput, secret: string, warning = false) {
  return withPlantingInstance({ ...input, react(message) {
    if (!('id' in message && 'method' in message) || message.method !== 'turn/start') return undefined;
    const { threadId } = message.params as { threadId: string };
    return [
      receipt(message.id, NATIVE_TURN), turnStarted(threadId, NATIVE_TURN),
      at(threadId, NATIVE_TURN, 'item/commandExecution/outputDelta', { itemId: 'command', delta: `before ${secret.slice(0, 11)}` }),
      at(threadId, NATIVE_TURN, 'item/commandExecution/outputDelta', { itemId: 'command', delta: `${secret.slice(11)} after\n` }),
      at(threadId, NATIVE_TURN, 'item/completed', { item: { id: 'message', type: 'agentMessage', text: `before ${secret} after\n` } }),
      ...(warning ? [{ method: 'mcpServer/startupStatus/updated', params: { threadId, name: 'synthetic', status: 'failed', error: `before ${secret} after` } } as const] : []),
      turnCompleted(threadId, NATIVE_TURN),
    ];
  } }, async (instance) => {
    const run = await playTurn(instance, 'planted');
    assert.equal(run.failure, undefined);
    assert.deepEqual(content(run.events, 'command'), ['before ', '[REDACTED] after\n']);
    assert.deepEqual(content(run.events, 'message'), ['before [REDACTED] after\n']);
    if (warning) assert.equal(run.events.find((event) => event.type === 'runtime.warning')?.payload.message, 'before [REDACTED] after');
    assert.equal(JSON.stringify([run.published, instance.callbacks]).includes(secret), false);
  });
}

test('every vendor-documented Bedrock environment credential is guarded in streamed and snapshot output', async () => {
  // https://learn.chatgpt.com/docs/amazon-bedrock#access-keys
  for (const name of ['AWS_BEARER_TOKEN_BEDROCK', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) {
    const fake = `fake-${name.toLowerCase()}-0123456789abcdef`;
    await credentialPublication({ env: { [name]: fake }, policy: true }, fake);
  }
});

test('a literal MCP environment secret declared through extraSecretValues is guarded in native warnings', async () => {
  const secret = 'test-value-0000-literal-mcp-env';
  await credentialPublication({
    policy: true,
    extraSecretValues: [secret],
    answers: { 'config/read': ({ id }) => ({ id, result: { config: { mcp_servers: { synthetic: { env: { REVIEW_TOKEN: secret } } } } } }) },
  }, secret, true);
});
