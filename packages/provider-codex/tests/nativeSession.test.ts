// ------------------------------------------------------------------------------------------------
//                nativeSession.test.ts - Recorded native Codex turn through the public driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import {
  parseAgentApprovalOptionId,
  parseAgentCollaborationId,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentEvent,
} from '@agen-ai/agent-protocol';
import {
  admitTokenUsageEvent,
  createTokenUsageLedger,
  summarizeTokenUsageView,
  type AgentProviderOutput,
} from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { CODEX_RECORDED_TURNS, createScriptedCodexProcess, placeRecordedTurn } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const USER_AGENT = { userAgent: 'codex_cli_rs/0.167.2 (Ubuntu 24.4.0; x86_64) unknown' };

function canonicalEvents(outputs: readonly AgentProviderOutput[]): AgentEvent[] {
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
}

function recordUsage(sessionId: string, events: readonly AgentEvent[]) {
  let ledger = createTokenUsageLedger({ sessionId: parseAgentSessionId(sessionId) });
  const usageEvents = events.flatMap((event) => event.type === 'usage.observed' ? [event] : []);
  for (const event of usageEvents) {
    const admission = admitTokenUsageEvent(ledger, event);
    assert.equal(admission.status, 'recorded');
    if (admission.status === 'recorded') ledger = admission.ledger;
  }
  return summarizeTokenUsageView(ledger, usageEvents[0]!.payload.view.viewId);
}

test('a recorded native Codex turn maps subagents, MCP, hooks, images, approvals and subagent usage without errors', async (t) => {
  const codex = createScriptedCodexProcess();
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const imagePath = join(harness.workingDirectory, 'generated.png');
  await writeFile(imagePath, ONE_PIXEL_PNG);
  const recorded = placeRecordedTurn(CODEX_RECORDED_TURNS['native-subagent-turn'], {
    threadId: 'thread-native', workingDirectory: harness.workingDirectory, imagePath,
  });
  for (const message of [
    { id: 'agenai-codex-1', result: USER_AGENT },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-native' } } },
    { id: 'agenai-codex-5', result: { turn: { id: 'turn-native' } } },
    ...recorded.beforeApproval,
    recorded.approval!,
  ] as CodexAppServerInboundMessage[]) codex.push(message);
  const session = await harness.adapter.createSession(codexSessionInput(harness, {
    sessionId: 'codex-native-turn-session', configuration: codexTestConfiguration('codex-native-turn-configuration'),
  }));

  const execution = session.startTurn({
    turnId: parseAgentTurnId('codex-native-turn'),
    interactionMode: 'default',
    parts: [{ type: 'text', text: 'Write parser tests.' }],
  });
  const waiting = canonicalEvents(await Array.fromAsync(readProviderOutputs(execution.outputs)));
  const opened = waiting.find((event) => event.type === 'request.opened');
  assert.ok(opened?.type === 'request.opened' && opened.payload.request.requestKind === 'approval');
  assert.equal(opened.payload.request.subject.kind, 'command');
  assert.deepEqual(opened.payload.request.options.map((option) => option.optionId),
    ['accept', 'acceptForSession', 'acceptWithExecpolicyAmendment', 'decline', 'cancel']);

  assert.deepEqual(await execution.resolveRequest({ resolution: {
    requestKind: 'approval',
    requestId: opened.payload.request.requestId,
    disposition: 'selected',
    optionId: parseAgentApprovalOptionId('accept'),
  } }), { status: 'delivered' });
  for (const message of recorded.afterApproval) codex.push(message);
  const events = [...waiting, ...canonicalEvents(await Array.fromAsync(readProviderOutputs(execution.outputs)))];

  assert.deepEqual(codex.sentMessages.filter((message) => 'result' in message), [
    { id: 'approval-1', result: { decision: 'accept' } },
  ]);
  const terminal = events.at(-1);
  assert.ok(terminal?.type === 'turn.completed');
  assert.equal(terminal.payload.outcome, 'completed');

  const nodes = events.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node] : []);
  assert.deepEqual(nodes.map((node) => node.status), ['starting', 'running', 'completed']);
  assert.equal(new Set(nodes.map((node) => node.collaborationId)).size, 1);
  assert.equal(nodes[0]!.objective, 'Write parser tests.');
  assert.equal(nodes.at(-1)!.progress, 'Added 12 parser tests.');

  const completedItems = events.flatMap((event) => event.type === 'item.completed' ? [event.payload] : []);
  const details = (kind: string) => completedItems.filter((item) => item.itemKind === kind)
    .map((item) => 'details' in item ? item.details : undefined);
  assert.deepEqual(details('mcp_tool_call'), [{ serverName: 'docs', toolName: 'search', durationMs: 50 }]);
  assert.deepEqual(details('collaboration_tool_call'), [
    { toolName: 'spawnAgent', actionSummary: 'Start a subagent' },
    { toolName: 'wait', actionSummary: 'Wait for subagents' },
  ]);
  assert.deepEqual(details('dynamic_tool_call').map((detail) => detail && 'toolName' in detail ? detail.toolName : null),
    ['userPromptSubmit', 'browser.open', 'sleep', 'image_generation']);
  assert.equal(details('unknown').length, 2);
  assert.equal(details('command_execution').length, 1);

  const usage = recordUsage('codex-native-turn-session', events);
  assert.deepEqual(usage?.total.counters.inputTokens, { kind: 'exact', value: 35 });
  assert.deepEqual(usage?.total.counters.outputTokens, { kind: 'exact', value: 16 });

  const resources = events.flatMap((event) => event.type === 'resource.updated' ? [event.payload.resource] : []);
  assert.deepEqual(resources.map((resource) => resource.status), ['pending', 'available']);
  const image = resources.at(-1)!;
  assert.equal(image.mediaType, 'image/png');
  assert.equal(image.widthPixels, 1);
  assert.equal(image.summary, 'A parser diagram');

  assert.equal(session.generatedResources.kind, 'supported');
  if (session.generatedResources.kind !== 'supported') return;
  const inspection = await session.generatedResources.getGeneratedResource({ resourceId: image.resourceId });
  assert.ok(inspection.candidate?.source.kind === 'bytes');
  assert.deepEqual(Buffer.from(inspection.candidate.source.bytes), ONE_PIXEL_PNG);

  assert.equal(session.collaboration.kind, 'supported');
  if (session.collaboration.kind !== 'supported') return;
  assert.deepEqual(await session.collaboration.controlCollaboration({
    control: { action: 'inspect', collaborationId: parseAgentCollaborationId(nodes[0]!.collaborationId) },
  }), nodes.at(-1));
  await session.close({ reason: 'other' });
});

test("a subagent's own subagent becomes its child node, asks through the parent turn and counts in session usage", async (t) => {
  const usage = (threadId: string, turnId: string, input: number, output: number) => ({ method: 'thread/tokenUsage/updated', params: {
    threadId, turnId, tokenUsage: {
      total: { totalTokens: input + output, inputTokens: input, cachedInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 },
      last: { totalTokens: input + output, inputTokens: input, cachedInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 },
    } } });
  const spawn = (threadId: string, turnId: string, receiver: string, prompt: string) => ({ method: 'item/completed', params: {
    threadId, turnId, completedAtMs: 1, item: {
      type: 'collabAgentToolCall', id: `spawn-${receiver}`, tool: 'spawnAgent', status: 'completed', senderThreadId: threadId,
      receiverThreadIds: [receiver], agentsStates: { [receiver]: { status: 'running', message: null } }, prompt,
    } } });
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: USER_AGENT },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-parent' } } },
    { id: 'agenai-codex-5', result: { turn: { id: 'turn-parent' } } },
    { method: 'turn/started', params: { threadId: 'thread-parent', turn: { id: 'turn-parent', items: [], status: 'inProgress' } } },
    spawn('thread-parent', 'turn-parent', 'thread-child', 'Split the parser work.'),
    spawn('thread-child', 'turn-child', 'thread-grandchild', 'Run the parser tests.'),
    usage('thread-grandchild', 'turn-grandchild', 20, 5),
    usage('thread-parent', 'turn-parent', 100, 10),
    { id: 'grandchild-approval', method: 'item/commandExecution/requestApproval', params: {
      threadId: 'thread-grandchild', turnId: 'turn-grandchild', itemId: 'grandchild-command', startedAtMs: 2,
      command: 'pnpm test', cwd: '/workspace', availableDecisions: ['accept', 'decline', 'cancel'] } },
  ] as CodexAppServerInboundMessage[]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness, {
    sessionId: 'codex-nested-subagent-session', configuration: codexTestConfiguration('codex-nested-subagent-configuration'),
  }));
  const execution = session.startTurn({
    turnId: parseAgentTurnId('codex-nested-subagent-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Delegate.' }],
  });
  const waiting = canonicalEvents(await Array.fromAsync(readProviderOutputs(execution.outputs)));
  const nodes = waiting.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node] : []);
  const [child, grandchild] = nodes;
  assert.equal(nodes.length, 2);
  assert.equal(child!.parentCollaborationId, undefined);
  assert.equal(grandchild!.parentCollaborationId, child!.collaborationId);
  assert.equal(grandchild!.rootCollaborationId, child!.collaborationId);
  assert.equal(grandchild!.objective, 'Run the parser tests.');
  const opened = waiting.find((event) => event.type === 'request.opened');
  assert.ok(opened?.type === 'request.opened' && opened.payload.request.requestKind === 'approval');
  assert.equal(opened.providerRefs?.conversationId, 'thread-grandchild');

  assert.deepEqual(await execution.resolveRequest({ resolution: {
    requestKind: 'approval', requestId: opened.payload.request.requestId, disposition: 'selected',
    optionId: parseAgentApprovalOptionId('accept'),
  } }), { status: 'delivered' });
  for (const message of [
    { method: 'serverRequest/resolved', params: { threadId: 'thread-grandchild', requestId: 'grandchild-approval' } },
    { method: 'item/completed', params: { threadId: 'thread-child', turnId: 'turn-child', item: {
      type: 'subAgentActivity', id: 'grandchild-done', kind: 'completed', agentThreadId: 'thread-grandchild', agentPath: 'worker/tester',
    } } },
    { method: 'turn/completed', params: { threadId: 'thread-parent', turn: { id: 'turn-parent', items: [], status: 'completed' } } },
  ] as CodexAppServerInboundMessage[]) codex.push(message);
  const events = [...waiting, ...canonicalEvents(await Array.fromAsync(readProviderOutputs(execution.outputs)))];
  assert.deepEqual(codex.sentMessages.filter((message) => 'result' in message), [
    { id: 'grandchild-approval', result: { decision: 'accept' } },
  ]);
  const finalGrandchild = events.flatMap((event) => event.type === 'collaboration.updated'
    && event.payload.node.collaborationId === grandchild!.collaborationId ? [event.payload.node] : []).at(-1);
  assert.equal(finalGrandchild?.status, 'completed');
  assert.equal(events.at(-1)?.type, 'turn.completed');

  const total = recordUsage('codex-nested-subagent-session', events)?.total.counters;
  assert.deepEqual([total?.inputTokens, total?.outputTokens], [{ kind: 'exact', value: 120 }, { kind: 'exact', value: 15 }]);
  await session.close({ reason: 'other' });
});

test('a subagent status Codex reports after its parent turn ended reaches the member in the next turn', async (t) => {
  const thread = 'thread-native';
  const turnStarted = (id: string) => ({ method: 'turn/started', params: { threadId: thread, turn: { id, items: [], status: 'inProgress' } } });
  const turnCompleted = (id: string) => ({ method: 'turn/completed', params: { threadId: thread, turn: { id, items: [], status: 'completed' } } });
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: USER_AGENT },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: thread } } },
    { id: 'agenai-codex-5', result: { turn: { id: 'turn-1' } } },
    turnStarted('turn-1'),
    { method: 'item/completed', params: { threadId: thread, turnId: 'turn-1', item: {
      type: 'collabAgentToolCall', id: 'collab-spawn-1', tool: 'spawnAgent', status: 'completed', senderThreadId: thread,
      receiverThreadIds: ['thread-child'], agentsStates: { 'thread-child': { status: 'running', message: null } }, prompt: 'Write parser tests.',
    } } },
    turnCompleted('turn-1'),
  ] as CodexAppServerInboundMessage[]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness, {
    sessionId: 'codex-late-subagent-session', configuration: codexTestConfiguration('codex-late-subagent-configuration'),
  }));
  const run = async (turnId: string) => canonicalEvents(await Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId(turnId), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  }).outputs)));
  const nodeStatuses = (events: readonly AgentEvent[]) =>
    events.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node.status] : []);

  assert.deepEqual(nodeStatuses(await run('codex-late-subagent-turn-1')), ['running']);
  for (const message of [
    { method: 'item/completed', params: { threadId: thread, turnId: 'turn-1', item: {
      type: 'subAgentActivity', id: 'activity-1', kind: 'completed', agentThreadId: 'thread-child', agentPath: 'worker',
    } } },
    { id: 'agenai-codex-6', result: { turn: { id: 'turn-2' } } },
    turnStarted('turn-2'),
    turnCompleted('turn-2'),
  ] as CodexAppServerInboundMessage[]) codex.push(message);
  const second = await run('codex-late-subagent-turn-2');
  assert.equal(second[0]?.type, 'turn.started');
  assert.deepEqual(nodeStatuses(second), ['completed']);
  assert.equal(second.some((event) => event.type === 'item.completed'), false);
  await session.close({ reason: 'other' });
});
