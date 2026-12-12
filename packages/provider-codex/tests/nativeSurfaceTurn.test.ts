// ------------------------------------------------------------------------------------------------
//                nativeSurfaceTurn.test.ts - Codex's plan, reasoning, patch, diff, hook and MCP progress notifications through the public driver - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const THREAD = 'thr_surface';
const TURN = 'turn_surface';
const note = (method: string, params: CodexJsonObject = {}) =>
  ({ method, params: { threadId: THREAD, turnId: TURN, ...params } }) as CodexAppServerInboundMessage;
const item = (method: 'item/started' | 'item/completed', value: CodexJsonObject) => note(method, { item: value });

const DIFF = ['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1,2 @@', '-old', '+new', '+added', ''].join('\n');
const CHANGE = { path: 'src/a.ts', kind: { type: 'update', move_path: null }, diff: DIFF };
const hookRun = (status: 'running' | 'completed', statusMessage: string) => ({
  id: 'hook-run-1', eventName: 'preToolUse', handlerType: 'command', executionMode: 'sync', scope: 'turn', displayOrder: 0, entries: [],
  sourcePath: '/workspace/.codex/hooks.json', startedAt: 1789000000250, status, statusMessage,
  ...(status === 'completed' ? { completedAt: 1789000000300, durationMs: 50 } : {}),
});
const fileChange = (id: string, status: string) => ({ type: 'fileChange', id, status, changes: status === 'completed' ? [CHANGE] : [] });
const mcpCall = (status: string) => ({ type: 'mcpToolCall', id: 'mcp-1', server: 'docs', tool: 'search', status, arguments: {} });

const TRAFFIC: readonly CodexAppServerInboundMessage[] = [
  { id: 'agenai-codex-5', result: { turn: { id: TURN, status: 'inProgress' } } },
  note('turn/started', { turn: { id: TURN, items: [], status: 'inProgress' } }),
  item('item/started', { type: 'plan', id: 'plan-1', text: '' }),
  note('item/plan/delta', { itemId: 'plan-1', delta: 'Inspect the workspace.' }),
  item('item/completed', { type: 'plan', id: 'plan-1', text: 'Inspect the workspace.' }),
  note('turn/plan/updated', { explanation: 'Two steps.', plan: [{ step: 'Read the tests', status: 'completed' }, { step: 'Edit', status: 'inProgress' }] }),
  item('item/started', { type: 'reasoning', id: 'reasoning-1', summary: [], content: [] }),
  note('item/reasoning/summaryTextDelta', { itemId: 'reasoning-1', summaryIndex: 0, delta: 'Reading the tests.' }),
  note('item/reasoning/textDelta', { itemId: 'reasoning-1', contentIndex: 0, delta: 'The tests import the driver.' }),
  item('item/completed', { type: 'reasoning', id: 'reasoning-1', summary: [], content: [] }),
  note('hook/started', { run: hookRun('running', 'Checking the command') }),
  note('hook/completed', { run: hookRun('completed', 'Allowed') }),
  item('item/started', mcpCall('inProgress')),
  note('item/mcpToolCall/progress', { itemId: 'mcp-1', message: 'Fetching page 2' }),
  item('item/completed', { ...mcpCall('completed'), result: { content: [] } }),
  item('item/started', fileChange('patch-1', 'inProgress')),
  note('item/fileChange/patchUpdated', { itemId: 'patch-1', changes: [CHANGE] }),
  item('item/completed', fileChange('patch-1', 'completed')),
  item('item/started', fileChange('patch-2', 'inProgress')),
  note('item/fileChange/outputDelta', { itemId: 'patch-2', delta: 'Success. Updated src/a.ts\n' }),
  item('item/completed', fileChange('patch-2', 'completed')),
  note('turn/diff/updated', { diff: DIFF }),
  note('turn/completed', { turn: { id: TURN, items: [], status: 'completed' } }),
];

async function turnEvents(t: test.TestContext): Promise<readonly AgentEvent[]> {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: THREAD } } },
    ...TRAFFIC,
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  t.after(() => session.close({ reason: 'other' }));
  const outputs = await Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId('codex-surface-turn'), interactionMode: 'default', summary: 'Edit', parts: [{ type: 'text', text: 'Edit' }],
  }).outputs));
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
}

/** Each item's text per stream, in the order the streams first published. */
function streams(events: readonly AgentEvent[]): readonly (readonly [string, string])[] {
  const texts = new Map<string, [string, string]>();
  for (const event of events) {
    if (event.type !== 'content.delta') continue;
    const { itemId, streamKind, delta } = event.payload;
    const stream = texts.get(`${itemId} ${streamKind}`) ?? [streamKind, ''];
    texts.set(`${itemId} ${streamKind}`, [streamKind, stream[1] + delta]);
  }
  return [...texts.values()];
}

// ------------------------------------------------------------------------------------------------
//                Turn Notifications
// ------------------------------------------------------------------------------------------------

test("Codex's plan, reasoning and patch notifications stream as the matching content of their items", async (t) => {
  assert.deepEqual(streams(await turnEvents(t)), [
    ['plan_text', 'Inspect the workspace.'],
    ['reasoning_summary', 'Reading the tests.'],
    ['reasoning_text', 'The tests import the driver.'],
    ['file_change_output', DIFF],
    ['file_change_output', `Success. Updated src/a.ts\n${DIFF}`],
  ]);
});

test("Codex's plan and aggregated diff are the turn's plan and diff updates", async (t) => {
  const events = await turnEvents(t);
  const plans = events.flatMap((event) => event.type === 'turn.plan.updated'
    ? [[event.payload.explanation, event.payload.steps.map(({ text, status }) => [text, status])]] : []);
  assert.deepEqual(plans, [['Two steps.', [['Read the tests', 'completed'], ['Edit', 'in_progress']]]]);
  const diffs = events.flatMap((event) => event.type === 'turn.diff.updated' ? [event.payload] : []);
  assert.deepEqual(diffs, [{ summary: 'Codex updated 1 file.', fileCount: 1, byteSize: Buffer.byteLength(DIFF), additions: 2, deletions: 1 }]);
});

test("a hook run and an MCP tool call's progress are progress updates of their own kinds", async (t) => {
  const progress = (await turnEvents(t)).flatMap((event) => event.type === 'progress.updated'
    ? [[event.payload.kind, event.payload.phase, event.payload.title ?? null, event.payload.message ?? null]] : []);
  assert.deepEqual(progress, [
    ['hook', 'started', 'preToolUse', 'Checking the command'],
    ['hook', 'completed', 'preToolUse', 'Allowed'],
    ['tool', 'updated', null, 'Fetching page 2'],
  ]);
});
