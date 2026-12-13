// ------------------------------------------------------------------------------------------------
//                turnCompaction.test.ts - A compaction turn closes its item on every ending, and success needs Codex's own success - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  parseAgentOperationId,
  parseAgentOperationInvocationId,
  parseAgentProviderConversationId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import type { CodexAppServerInboundMessage, CodexJsonValue } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { CONNECTION_WARNING, codexNullableIdNotifications } from './support/turnConnectionTraffic.js';

const THREAD = 'thread-compaction';
const NATIVE_TURN = 'compact-turn';
const INVOCATION = parseAgentOperationInvocationId('codex-turn-compaction');

const turnStarted: CodexAppServerInboundMessage = { method: 'turn/started', params: { threadId: THREAD, turn: { id: NATIVE_TURN } } };
const compactionItem = (method: 'item/started' | 'item/completed'): CodexAppServerInboundMessage =>
  ({ method, params: { threadId: THREAD, turnId: NATIVE_TURN, item: { id: 'compact-item', type: 'contextCompaction' } } });
const turnCompleted = (status: string, error: CodexJsonValue = null): CodexAppServerInboundMessage =>
  ({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: NATIVE_TURN, items: [], status, error } } });

/** A resumed idle session whose compaction is running; `receipt` is Codex's `thread/compact/start` result. */
async function compacting(t: TestContext, receipt: CodexJsonValue | 'lost' = {}) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: THREAD } } },
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  assert.ok(harness.adapter.resumption.kind === 'supported');
  const session = await harness.adapter.resumption.resumeSession({
    ...codexSessionInput(harness, { sessionId: 'codex-turn-compaction-session' }),
    binding: { conversationId: parseAgentProviderConversationId(THREAD) },
  });
  assert.ok(session.operations.kind === 'supported');
  const outputs: AgentProviderOutput[] = [];
  const operation = session.operations.invokeOperation({
    invocation: { invocationId: INVOCATION, operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('codex-turn-compaction'),
    onOutput: (output) => { outputs.push(output); },
  });
  const settled = Promise.resolve(operation).then((result) => ({ result }), (error: unknown) => ({ error }));
  const requestId = await sentId(codex, 'thread/compact/start');
  if (receipt !== 'lost') codex.push({ id: requestId, result: receipt });
  return { codex, outputs, settled: () => settleWithin(settled, 'the compaction to settle') };
}

async function sentId(codex: ScriptedCodexProcess, method: string) {
  const find = () => codex.sentMessages.find((message) => 'method' in message && message.method === method && 'id' in message);
  await waitUntil(() => find() !== undefined, `Codex to receive ${method}`);
  const sent = find()!;
  assert.ok('id' in sent);
  return sent.id;
}

const items = (outputs: readonly AgentProviderOutput[]) => outputs.flatMap((output) =>
  output.kind === 'event' && (output.event.type === 'item.started' || output.event.type === 'item.completed')
    ? [[output.event.type, output.event.providerRefs?.itemId, output.event.payload.status]] : []);

// ------------------------------------------------------------------------------------------------
//                Every Ending Closes The Item
// ------------------------------------------------------------------------------------------------

test('a compaction Codex ends without completing its item closes the item with the ending', async (t) => {
  const error = { message: 'Compaction failed.', codexErrorInfo: 'other', additionalDetails: null };
  for (const [name, ending, status, closed] of [
    ['interrupted', turnCompleted('interrupted'), 'canceled', 'canceled'],
    ['failed', turnCompleted('failed', error), 'failed', 'failed'],
  ] as const) {
    await t.test(name, async (child) => {
      const { codex, outputs, settled } = await compacting(child);
      for (const message of [turnStarted, compactionItem('item/started'), ending]) codex.push(message);
      const { result } = await settled() as { result?: { invocationId: string; status: string } };
      assert.deepEqual([result?.invocationId, result?.status], [INVOCATION, status]);
      assert.deepEqual(items(outputs), [['item.started', 'compact-item', 'in_progress'], ['item.completed', 'compact-item', closed]]);
    });
  }
});

test("a compaction whose transport fails closes its item as failed before the failure reaches the caller", async (t) => {
  const { codex, outputs, settled } = await compacting(t);
  for (const message of [turnStarted, compactionItem('item/started')]) codex.push(message);
  await waitUntil(() => items(outputs).length > 0, 'the item to start');
  codex.exit(1);
  const { error } = await settled() as { error?: unknown };
  assert.match(String(error), /exit|closed/u);
  assert.deepEqual(items(outputs), [['item.started', 'compact-item', 'in_progress'], ['item.completed', 'compact-item', 'failed']]);
});

test('a compaction start with a lost receipt still publishes the buffered item and its settlement', async (t) => {
  const { codex, outputs, settled } = await compacting(t, 'lost');
  for (const message of [turnStarted, compactionItem('item/started')]) codex.push(message);
  codex.exit(1);
  const end = await settled();
  assert.match(String('error' in end ? end.error : undefined), /exit|closed/u);
  assert.deepEqual(items(outputs), [['item.started', 'compact-item', 'in_progress'], ['item.completed', 'compact-item', 'failed']]);
});

test('a canceled compaction retains native Guardian failure evidence', async (t) => {
  const { codex, outputs, settled } = await compacting(t);
  const message = 'Guardian interrupted the compaction.';
  for (const native of [turnStarted, compactionItem('item/started'), turnCompleted('interrupted', {
    message, codexErrorInfo: 'tooManyDenials', additionalDetails: null,
  })]) codex.push(native);
  const end = await settled();
  assert.equal('result' in end && end.result.status, 'canceled');
  assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'runtime.error'
    ? [output.event.payload.error.message] : []), [message]);
});

// ------------------------------------------------------------------------------------------------
//                Newer Codex Versions
// ------------------------------------------------------------------------------------------------

test('a compaction receipt with a field a newer Codex added still compacts; an unknown ending status is not success', async (t) => {
  for (const [name, receipt, status, expected] of [
    ['receipt with an added field', { addedByNewerCodex: { kept: true } }, 'completed', 'completed'],
    ['unknown ending status', {}, 'pausedByNewerCodex', 'failed'],
  ] as const) {
    await t.test(name, async (child) => {
      const { codex, settled } = await compacting(child, receipt);
      for (const message of [turnStarted, compactionItem('item/started'), compactionItem('item/completed'), turnCompleted(status)]) {
        codex.push(message);
      }
      const { result } = await settled() as { result?: { status: string } };
      assert.equal(result?.status, expected);
    });
  }
});

test('a compaction reads none of the fields of account and configuration notifications a newer Codex reshapes', async (t) => {
  const { codex, settled } = await compacting(t);
  for (const message of [
    turnStarted,
    { method: 'account/rateLimits/updated', params: { addedByNewerCodex: { kept: true } } },
    { method: 'configWarning', params: { details: 'A newer Codex moved its summary.' } },
    compactionItem('item/started'),
    compactionItem('item/completed'),
    turnCompleted('completed'),
  ] satisfies CodexAppServerInboundMessage[]) codex.push(message);
  const { result } = await settled() as { result?: { status: string } };
  assert.equal(result?.status, 'completed');
});

// ------------------------------------------------------------------------------------------------
//                Session And Connection Traffic
// ------------------------------------------------------------------------------------------------

const warnings = (outputs: readonly AgentProviderOutput[]) => outputs.flatMap((output) =>
  output.kind === 'event' && output.event.type === 'runtime.warning' ? [[output.event.payload.code, output.event.payload.message]] : []);

test("a compaction publishes Codex's session and connection warnings, and no notification without a thread or turn fails it", async (t) => {
  const { codex, outputs, settled } = await compacting(t);
  for (const message of [
    turnStarted,
    ...codexNullableIdNotifications(THREAD),
    { method: 'warning', params: { threadId: THREAD, message: 'Codex is close to the context window.' } },
    { method: 'guardianWarning', params: { threadId: THREAD, message: 'The guardian paused a command.' } },
    { method: 'deprecationNotice', params: { summary: 'A setting is deprecated.', details: null } },
    compactionItem('item/started'),
    compactionItem('item/completed'),
    turnCompleted('completed'),
  ] satisfies CodexAppServerInboundMessage[]) codex.push(message);
  const { result } = await settled() as { result?: { status: string } };
  assert.equal(result?.status, 'completed');
  assert.deepEqual(warnings(outputs), [
    ['codex_warning', CONNECTION_WARNING], ['codex_mcp_server_startup_failed', 'The tickets server needs a new sign-in.'],
    ['codex_mcp_server_login_failed', 'The sign-in was canceled.'], ['codex_warning', 'Codex is close to the context window.'],
    ['codex_guardian_warning', 'The guardian paused a command.'], ['codex_deprecation_notice', 'A setting is deprecated.'],
  ]);
});

test("Codex's own callbacks during a compaction are answered as they arrive, not held for the next turn", async (t) => {
  const { codex, settled } = await compacting(t);
  const before = Math.floor(Date.now() / 1_000);
  for (const message of [
    turnStarted,
    { id: 'clock', method: 'currentTime/read', params: {} },
    { id: 'tool', method: 'item/tool/call', params: {
      threadId: 'thread-subagent', turnId: 'turn-subagent', callId: 'call-1', tool: 'lookup', arguments: {} } },
    compactionItem('item/started'),
    compactionItem('item/completed'),
    turnCompleted('completed'),
  ] satisfies CodexAppServerInboundMessage[]) codex.push(message);
  const { result } = await settled() as { result?: { status: string } };
  assert.equal(result?.status, 'completed');
  const answers = codex.sentMessages.filter((message) => !('method' in message));
  const time = (answers[0] as { result?: { currentTimeAt?: number } } | undefined)?.result?.currentTimeAt ?? 0;
  assert.ok(time >= before && time <= Math.floor(Date.now() / 1_000));
  assert.deepEqual(answers, [
    { id: 'clock', result: { currentTimeAt: time } },
    { id: 'tool', result: {
      contentItems: [{ type: 'inputText', text: 'No client handler is registered for this dynamic tool in this session.' }], success: false } },
  ]);
});
