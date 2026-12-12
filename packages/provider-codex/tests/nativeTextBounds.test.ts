import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { AT, piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';

const before = (limit: number) => 'a'.repeat(limit - 1);
const over = (limit: number) => `${before(limit)}💡`;
const item = (type: string, values: CodexJsonObject, method = 'item/started') =>
  piece(method, { item: { type, id: 'bounded-item', ...values } });
const child = 'child-bounded-text';
const spawned = item('collabAgentToolCall', {
  id: 'bounded-spawn', tool: 'spawnAgent', status: 'completed', senderThreadId: AT.threadId,
  receiverThreadIds: [child], agentsStates: { [child]: { status: 'running' } }, prompt: over(4_000),
}, 'item/completed');

interface FieldCase {
  readonly name: string;
  readonly native: readonly CodexAppServerInboundMessage[];
  readonly type: AgentEvent['type'];
  readonly expected: Readonly<Record<string, unknown>>;
}

const cases: readonly FieldCase[] = [
  { name: 'command summary and working path', native: [item('commandExecution', { status: 'inProgress', command: over(2_000), cwd: 'p'.repeat(501) })],
    type: 'item.started', expected: { 'details.commandSummary': before(2_000), 'details.workingPath': undefined, 'details.truncated': true } },
  { name: 'file change path', native: [item('fileChange', { status: 'inProgress', changes: [
    { path: 'p'.repeat(501), kind: { type: 'add' }, diff: 'long file name\n' }, { path: 'README.md', kind: { type: 'add' }, diff: 'README\n' },
  ] })], type: 'item.started', expected: { 'details.changes': [{ path: 'README.md', changeKind: 'created' }], 'details.truncated': true } },
  { name: 'display path of a viewed image', native: [item('imageView', { path: 'p'.repeat(501) })],
    type: 'item.started', expected: { itemKind: 'image_view', details: undefined } },
  { name: 'search query', native: [item('webSearch', { query: over(2_000) })], type: 'item.started',
    expected: { 'details.querySummary': before(2_000), 'details.truncated': true } },
  { name: 'review target', native: [item('enteredReviewMode', { review: over(4_000) })], type: 'item.started',
    expected: { 'details.target': before(4_000), 'details.truncated': true } },
  { name: 'review report', native: [item('exitedReviewMode', { review: over(4_000) })], type: 'item.started',
    expected: { 'details.report': before(4_000), 'details.truncated': true } },
  { name: 'MCP server and tool names', native: [item('mcpToolCall', { status: 'inProgress', server: over(160), tool: over(160) })],
    type: 'item.started', expected: { 'details.serverName': before(160), 'details.toolName': before(160), 'details.truncated': true } },
  { name: 'dynamic tool name', native: [item('dynamicToolCall', { status: 'inProgress', tool: over(160) })],
    type: 'item.started', expected: { 'details.toolName': before(160), 'details.truncated': true } },
  { name: 'function output title', native: [item('functionCallOutput', { name: over(200), output: [] })],
    type: 'item.started', expected: { title: before(200) } },
  { name: 'generated image action summary', native: [item('imageGeneration', { status: 'generating', revisedPrompt: over(2_000) })],
    type: 'item.started', expected: { 'details.actionSummary': before(2_000), 'details.truncated': true } },
  { name: 'generated image resource summary', native: [item('imageGeneration', { status: 'failed', revisedPrompt: over(2_000) }, 'item/completed')],
    type: 'resource.updated', expected: { 'resource.summary': before(2_000) } },
  { name: 'aggregate plan step and explanation', native: [piece('turn/plan/updated', { explanation: over(2_000), plan: [{ step: over(4_000), status: 'pending' }] })],
    type: 'turn.plan.updated', expected: { explanation: before(2_000), 'steps.0.text': before(4_000) } },
  { name: 'hook title and progress message', native: [piece('hook/started', { run: { id: 'hook-bounded', eventName: over(200), statusMessage: over(4_000) } })],
    type: 'progress.updated', expected: { title: before(200), message: before(4_000) } },
  { name: 'hook item title', native: [piece('hook/started', { run: { id: 'hook-bounded', eventName: over(160) } }),
    item('hookPrompt', { fragments: [{ hookRunId: 'hook-bounded', text: 'A hook ran.' }] })],
    type: 'item.started', expected: { 'details.toolName': before(160), 'details.truncated': true } },
  { name: 'MCP tool progress message', native: [piece('item/mcpToolCall/progress', { itemId: 'bounded-item', message: over(4_000) })],
    type: 'progress.updated', expected: { message: before(4_000) } },
  { name: 'native warning message', native: [piece('warning', { message: over(4_000) })],
    type: 'runtime.warning', expected: { message: before(4_000) } },
  { name: 'native warning details', native: [piece('configWarning', { summary: 'Configuration warning', details: over(4_000) })],
    type: 'runtime.warning', expected: { message: before(4_000) } },
  { name: 'native warning context status', native: [piece('model/rerouted', { fromModel: 'from', toModel: 'to', reason: over(160) })],
    type: 'runtime.warning', expected: { 'context.status': before(160) } },
  { name: 'runtime error message', native: [piece('error', { error: { code: 0, message: over(4_000), codexErrorInfo: 'unauthorized' }, willRetry: true })],
    type: 'runtime.retrying', expected: { 'error.message': before(4_000) } },
  { name: 'collaboration objective and title', native: [
    { method: 'thread/started', params: { thread: { id: child, agentNickname: over(200) } } }, spawned,
  ], type: 'collaboration.updated', expected: { 'node.title': before(200), 'node.objective': before(4_000) } },
  { name: 'collaboration progress on an activity report', native: [spawned,
    item('collabAgentToolCall', { tool: 'wait', status: 'completed', senderThreadId: AT.threadId, receiverThreadIds: [child],
      agentsStates: { [child]: { status: 'errored', message: over(2_000) } } }, 'item/completed'),
  ], type: 'collaboration.updated', expected: { 'node.progress': before(2_000), 'node.outcome.error.message': over(2_000) } },
];

function field(value: unknown, path: string) {
  return path.split('.').reduce<unknown>((current, name) => current !== null && typeof current === 'object'
    ? (current as Record<string, unknown>)[name] : undefined, value);
}

test('native bounded fields survive registry validation at one character over their limit', async (t) => {
  const turnsByPrompt = Object.fromEntries(cases.map(({ name, native }) => [name, scriptedTurn(native)]));
  await withPlantingInstance({ turnsByPrompt }, async (codex) => {
    for (const entry of cases) {
      await t.test(entry.name, async () => {
        const result = await playTurn(codex, entry.name);
        assert.equal(result.failure, undefined);
        const terminal = result.events.at(-1);
        assert.ok(terminal?.type === 'turn.completed' && terminal.payload.outcome === 'completed');
        const event = result.events.findLast((candidate) => candidate.type === entry.type);
        assert.ok(event?.type === entry.type);
        for (const [path, expected] of Object.entries(entry.expected)) assert.deepEqual(field(event.payload, path), expected, path);
      });
    }
  });
  assert.equal(cases.reduce((count, entry) => count + Object.keys(entry.expected).length, 0), 37);
});

test('an oversized native turn and item reference keeps stable correlation and the terminal', async () => {
  const turnId = 't'.repeat(513);
  const nativeItem = 'i'.repeat(513);
  const recorded = scriptedTurn([
    item('agentMessage', { id: nativeItem, text: '' }),
    piece('item/agentMessage/delta', { itemId: nativeItem, delta: 'native text' }),
    item('agentMessage', { id: nativeItem, text: 'native text' }, 'item/completed'),
  ]);
  const native = JSON.parse(JSON.stringify(recorded).replaceAll(AT.turnId, turnId)) as typeof recorded;
  await withPlantingInstance({ turnsByPrompt: { references: native } }, async (codex) => {
    const result = await playTurn(codex, 'references');
    assert.equal(result.failure, undefined);
    const start = result.events.find((event) => event.type === 'turn.started');
    const deltas = result.events.flatMap((event) => event.type === 'content.delta' ? [event] : []);
    const complete = result.events.find((event) => event.type === 'item.completed');
    assert.ok(deltas.length > 0 && complete?.type === 'item.completed');
    // A tail the planted instance holds as a secret's possible start follows in a later delta of the same item.
    assert.equal(deltas.map(({ payload }) => payload.delta).join(''), 'native text');
    for (const delta of deltas) {
      assert.equal(delta.payload.itemId, complete.payload.itemId);
      assert.match(String(delta.providerRefs?.itemId), /^codex-reference-/u);
      assert.equal(delta.providerRefs?.itemId, complete.providerRefs?.itemId);
      assert.equal(delta.providerRefs?.turnId, start?.providerRefs?.turnId);
    }
    const terminal = result.events.at(-1);
    assert.ok(terminal?.type === 'turn.completed' && terminal.payload.outcome === 'completed');
    assert.equal(terminal.providerRefs?.turnId, start?.providerRefs?.turnId);
    assert.equal(terminal.providerRefs?.historyAnchor, undefined);
  });
});
