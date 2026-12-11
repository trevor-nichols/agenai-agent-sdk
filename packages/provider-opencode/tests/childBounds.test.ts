// ------------------------------------------------------------------------------------------------
//                childBounds.test.ts - No provider quota on a turn's or its subagents' text and tool calls (item 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const ROOT = OPENCODE_TEST_SESSION;
const CHILDREN = ['ses_child_bounds_000001', 'ses_child_bounds_000002'];

function event(sessionID: string, type: string, data: Readonly<Record<string, unknown>> = {}): OpenCodeRecordedEvent {
  return { event: { type, data: { sessionID, ...data } } };
}

const subagents = CHILDREN.flatMap((sessionId, index) => [
  event(sessionId, 'session.created', { parentID: ROOT, title: `Subagent ${index + 1}` }), event(sessionId, 'session.execution.started')]);

test('a subagent\'s text and the bound session\'s are published whole, however much they stream together', { timeout: 60_000 }, async () => {
  const megabyte = 'a'.repeat(1_024 * 1_024);
  const text = (sessionId: string): readonly OpenCodeRecordedEvent[] => {
    const part = { assistantMessageID: `msg_bounds_${sessionId}`, ordinal: 0 };
    return [event(sessionId, 'session.text.started', part), ...Array.from({ length: 3 }, () => event(sessionId, 'session.text.delta', { ...part, delta: megabyte })),
      event(sessionId, 'session.text.ended', part)];
  };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([...subagents, ...text(ROOT), ...text(CHILDREN[0]!)])] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Write a lot'));
    const streamed = (conversation: string) => ofType(events, 'content.delta').filter((entry) => entry.providerRefs?.conversationId === conversation)
      .reduce((total, entry) => total + Buffer.byteLength(entry.payload.delta), 0);
    assert.deepEqual([streamed(ROOT), streamed(CHILDREN[0]!)], [3 * 1_024 * 1_024, 3 * 1_024 * 1_024]);
  } finally {
    await harness.dispose();
  }
});

test('every tool call of a turn\'s subagents is an item, however many they make together', { timeout: 120_000 }, async () => {
  const calls = CHILDREN.flatMap((sessionId) => Array.from({ length: 600 }, (_, index) =>
    event(sessionId, 'session.tool.input.started', { assistantMessageID: `msg_bounds_${sessionId}`, id: `call_bounds_${index}`, name: 'read' })));
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([...subagents, ...calls])] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Read a lot'));
    const started = ofType(events, 'item.started').filter((entry) => CHILDREN.includes(entry.providerRefs?.conversationId ?? ''));
    assert.deepEqual(CHILDREN.map((sessionId) => started.filter((entry) => entry.providerRefs?.conversationId === sessionId).length), [600, 600]);
  } finally {
    await harness.dispose();
  }
});
