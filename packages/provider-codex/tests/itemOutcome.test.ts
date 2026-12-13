// ------------------------------------------------------------------------------------------------
//                itemOutcome.test.ts - Every item's outcome follows all of its native evidence - Dependencies: codexHarness, itemOutcomeCases
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { OUTCOME_CASES, type Outcome } from './support/itemOutcomeCases.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

// ------------------------------------------------------------------------------------------------
//                Driver
// ------------------------------------------------------------------------------------------------

const THREAD = 'thread-outcomes';
const TURN = 'turn-outcomes';

const itemMessage = (method: 'item/started' | 'item/completed', item: CodexJsonObject): CodexAppServerInboundMessage =>
  ({ method, params: { threadId: THREAD, turnId: TURN, item } });

/** One turn of Codex's item messages (by default its `item/completed` for each item), then Codex's end of the turn, through the public adapter. */
async function playTurn(
  t: TestContext,
  items: readonly CodexJsonObject[],
  turnStatus = 'completed',
  messages = items.map((item) => itemMessage('item/completed', item)),
): Promise<readonly AgentEvent[]> {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: THREAD } } },
    { id: 'agenai-codex-5', result: { turn: { id: TURN } } },
    { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } },
    ...messages,
    { method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: turnStatus } } },
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness, {
    sessionId: 'codex-item-outcome-session',
    configuration: codexTestConfiguration('codex-item-outcome-configuration'),
  }));
  const outputs = await settleWithin(Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId('codex-item-outcome-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Work.' }],
  }).outputs)), "the turn's outputs");
  await session.close({ reason: 'other' });
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
}

/** Each item's lifecycle events, by Codex's item id. */
function lifecycles(events: readonly AgentEvent[]): ReadonlyMap<string, readonly (readonly [string, string])[]> {
  const byItem = new Map<string, (readonly [string, string])[]>();
  for (const event of events) {
    if (event.type !== 'item.started' && event.type !== 'item.updated' && event.type !== 'item.completed') continue;
    const id = event.providerRefs?.itemId ?? '';
    byItem.set(id, [...byItem.get(id) ?? [], [event.type, event.payload.status]]);
  }
  return byItem;
}

/** Codex's completion settles an item whose outcome is known; any other stays open until the turn's end fails it. */
const lifecycleOf = (outcome: Outcome) => outcome === 'unknown'
  ? [['item.updated', 'unknown'], ['item.completed', 'failed']]
  : [['item.completed', outcome]];

// ------------------------------------------------------------------------------------------------
//                Outcomes
// ------------------------------------------------------------------------------------------------

test("every combination of every Codex item kind's evidence ends as the reference does, and only known success completes", async (t) => {
  const published = lifecycles(await playTurn(t, OUTCOME_CASES.map(({ item }) => item as CodexJsonObject)));
  const mismatches = OUTCOME_CASES.flatMap(({ item, expected }) => {
    const actual = published.get(item.id as string) ?? [];
    return JSON.stringify(actual) === JSON.stringify(lifecycleOf(expected))
      ? [] : [`${JSON.stringify(item)} expected ${expected}, published ${JSON.stringify(actual)}`];
  });
  assert.deepEqual(mismatches, []);
  assert.equal(OUTCOME_CASES.length, 810);
  assert.equal(published.size, 810);
  assert.deepEqual(new Set(OUTCOME_CASES.map(({ expected }) => expected)), new Set(['completed', 'failed', 'canceled', 'unknown']));
});

test("Cursor's shape, a denial or a decline whose result is absent, is never success", async (t) => {
  const mcp = { type: 'mcpToolCall', server: 'docs', tool: 'search', arguments: {} };
  const command = { type: 'commandExecution', command: 'rm -rf build', cwd: '/workspace', commandActions: [], aggregatedOutput: null };
  const shapes: readonly CodexJsonObject[] = [
    // core/src/mcp_tool_call.rs:2293, 2628-2665: a declined MCP call completes with Codex's error and no result.
    { ...mcp, id: 'mcp-declined', status: 'failed', result: null, error: { message: 'user rejected MCP tool call' } },
    { ...mcp, id: 'mcp-completed-without-result', status: 'completed', result: null, error: null },
    { ...mcp, id: 'mcp-completed-result-absent', status: 'completed' },
    // app-server/src/bespoke_event_handling.rs:1517-1552: a declined command has no exit code and no output.
    { ...command, id: 'command-declined', status: 'declined', exitCode: null },
    { ...command, id: 'command-completed-without-exit', status: 'completed', exitCode: null },
    { type: 'fileChange', id: 'patch-declined', changes: [], status: 'declined' },
    { type: 'dynamicToolCall', id: 'dynamic-without-success', namespace: 'browser', tool: 'open', arguments: {}, status: 'completed', success: null },
  ];
  const published = lifecycles(await playTurn(t, shapes));
  assert.deepEqual(Object.fromEntries(shapes.map(({ id }) => [id, published.get(id as string)])), {
    'mcp-declined': [['item.completed', 'failed']],
    'mcp-completed-without-result': lifecycleOf('unknown'),
    'mcp-completed-result-absent': lifecycleOf('unknown'),
    'command-declined': [['item.completed', 'canceled']],
    'command-completed-without-exit': lifecycleOf('unknown'),
    'patch-declined': [['item.completed', 'canceled']],
    'dynamic-without-success': lifecycleOf('unknown'),
  });
});

test("Codex's start of an item never settles it, whatever status it carries; its completion does", async (t) => {
  const command = { type: 'commandExecution', command: 'pnpm test', cwd: '/workspace', commandActions: [] };
  const starts = ['completed', 'failed', 'declined', 'inProgress'].map((status) => ({ ...command, id: `started-${status}`, status }));
  const published = lifecycles(await playTurn(t, [], 'completed', [
    ...starts.map((item) => itemMessage('item/started', item)),
    itemMessage('item/completed', { ...command, id: 'started-inProgress', status: 'completed', exitCode: 0 }),
  ]));
  assert.deepEqual(Object.fromEntries(starts.map(({ id }) => [id, published.get(id)])), {
    'started-completed': [['item.started', 'in_progress'], ['item.completed', 'failed']],
    'started-failed': [['item.started', 'in_progress'], ['item.completed', 'failed']],
    'started-declined': [['item.started', 'in_progress'], ['item.completed', 'failed']],
    'started-inProgress': [['item.started', 'in_progress'], ['item.completed', 'completed']],
  });
});

test("a turn status is read exactly as Codex sends it: another spelling of Codex's interrupt ends the turn as failed", async (t) => {
  const outcomes: string[] = [];
  for (const status of ['interrupted', 'Interrupted', 'COMPLETED', 'completed']) {
    const end = (await playTurn(t, [], status)).find((event) => event.type === 'turn.completed');
    assert.ok(end?.type === 'turn.completed');
    outcomes.push(end.payload.outcome);
  }
  assert.deepEqual(outcomes, ['canceled', 'failed', 'failed', 'completed']);
});
