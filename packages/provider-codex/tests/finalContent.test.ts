import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  type AgentEvent,
} from '@agen-ai/agent-protocol';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { canonicalEvents, completeNativeTurn, createProtocolSessionProcess, protocolTurn, startNativeTurn } from './support/protocolSession.js';

const THREAD = 'final-content-thread';
const TURN = 'final-content-turn';
const ITEM = { id: 'capture', type: 'commandExecution', command: 'printf capture' };
const commandStart = { method: 'item/started', params: { threadId: THREAD, turnId: TURN, item: { ...ITEM, status: 'inProgress' } } };
const commandDelta = { method: 'item/commandExecution/outputDelta', params: { threadId: THREAD, turnId: TURN, itemId: ITEM.id, delta: 'draft' } };
const commandCopy = (aggregatedOutput: string, status = 'completed'): CodexAppServerInboundMessage => ({
  method: 'item/completed', params: { threadId: THREAD, turnId: TURN, item: { ...ITEM, aggregatedOutput, status, exitCode: 0 } },
});

async function readTurn(t: TestContext, notifications: readonly CodexAppServerInboundMessage[]) {
  const codex = createProtocolSessionProcess({ threadId: THREAD, onTurnStart(process, id) {
    startNativeTurn(process, id, THREAD, TURN);
    for (const message of notifications) process.push(message);
    completeNativeTurn(process, THREAD, TURN);
  } });
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(harness.dispose);
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const events = canonicalEvents(await Array.fromAsync(session.startTurn(protocolTurn('final-content')).outputs));
  const last = events.at(-1);
  assert.ok(last?.type === 'turn.completed');
  assert.equal(last.payload.outcome, 'completed');
  return events;
}

function completed(events: readonly AgentEvent[]) {
  const terminal = events.find((event) => event.type === 'item.completed');
  assert.ok(terminal?.type === 'item.completed');
  return terminal;
}

function deltas(events: readonly AgentEvent[]) {
  return events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []);
}

test('a divergent command capture uses Unicode-safe chunks without replacing live history', async (t) => {
  const head = 'x'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH - 1);
  const events = await readTurn(t, [commandStart, commandDelta, commandCopy(head + '😀tail')]);
  assert.deepEqual(deltas(events), ['draft']);
  assert.deepEqual(completed(events).payload.finalContent, [
    { streamKind: 'command_output', chunkIndex: 0, text: head },
    { streamKind: 'command_output', chunkIndex: 1, text: '😀tail' },
  ]);
});

test('final command text retains 1 MiB and warns before publishing a marked truncation', async (t) => {
  const size = 1_048_576;
  const cases = [
    { name: 'exact', native: 'x'.repeat(size), kept: 'x'.repeat(size), truncated: false },
    { name: 'overflow', native: 'x'.repeat(size - 4) + '😀overflow',
      kept: 'x'.repeat(size - 4) + '…', truncated: true },
  ];
  for (const { name, native, kept, truncated } of cases) await t.test(name, async (t) => {
    const events = await readTurn(t, [commandStart, commandDelta, commandCopy(native)]);
    const terminal = completed(events);
    const content = terminal.payload.finalContent;
    assert.ok(content && content.length > 100);
    const text = content.map((entry) => entry.text).join('');
    assert.equal(text.length, kept.length);
    assert.ok(text === kept, 'the retained capture ends at the permitted character boundary');
    assert.ok(Buffer.byteLength(text) <= size);
    assert.deepEqual(content.map((entry) => entry.chunkIndex), content.map((_entry, index) => index));
    const warning = events.findIndex((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_item_final_content_truncated');
    assert.equal(warning !== -1, truncated);
    if (truncated) assert.ok(warning < events.indexOf(terminal));
  });
});

test('divergent reasoning uses the native part numbers in stream, part and chunk order', async (t) => {
  const refs = { threadId: THREAD, turnId: TURN };
  const item = { id: 'reasoning', type: 'reasoning' };
  const events = await readTurn(t, [
    { method: 'item/started', params: { ...refs, item: { ...item, summary: [], content: [] } } },
    { method: 'item/reasoning/textDelta', params: { ...refs, itemId: item.id, contentIndex: 1, delta: 'draft' } },
    { method: 'item/reasoning/summaryTextDelta', params: { ...refs, itemId: item.id, summaryIndex: 2, delta: 'draft' } },
    { method: 'item/reasoning/summaryTextDelta', params: { ...refs, itemId: item.id, summaryIndex: 0, delta: 'draft' } },
    { method: 'item/completed', params: { ...refs, item: { ...item, summary: ['First', '', 'Third'], content: ['', 'Second'] } } },
  ]);
  assert.deepEqual(deltas(events), ['draft', 'draft', 'draft']);
  assert.deepEqual(completed(events).payload.finalContent, [
    { streamKind: 'reasoning_summary', partIndex: 0, chunkIndex: 0, text: 'First' },
    { streamKind: 'reasoning_summary', partIndex: 2, chunkIndex: 0, text: 'Third' },
    { streamKind: 'reasoning_text', partIndex: 1, chunkIndex: 0, text: 'Second' },
  ]);
});

test('a later authoritative extension supersedes an open divergent observation', async (t) => {
  const events = await readTurn(t, [commandStart, commandDelta,
    commandCopy('tentative replacement', 'future'), commandCopy('draft tail')]);
  assert.deepEqual(deltas(events), ['draft', ' tail']);
  assert.equal(completed(events).payload.finalContent, undefined);
  assert.ok(events.every((event) => !('finalContent' in event.payload)));
});
