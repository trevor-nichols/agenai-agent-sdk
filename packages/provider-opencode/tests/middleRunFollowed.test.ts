// ------------------------------------------------------------------------------------------------
//                middleRunFollowed.test.ts - Review 34 B P1 1 (D56, review 44 B): a run from inside a key, half of it or more, replaced whatever follows
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const KEY = 'tv0000-r34b-middle-run-key-fake1';
const PIECE = `${KEY.slice(2, 30)} and more`;

function texts(outputs: readonly AgentProviderOutput[]): readonly string[] {
  const found = new Map<string, string>();
  for (const output of outputs) {
    if (output.kind === 'event' && output.event.type === 'content.delta') found.set(output.event.payload.itemId, (found.get(output.event.payload.itemId) ?? '') + output.event.payload.delta);
  }
  return [...found.values()];
}

test('a middle run of 28 of 32 followed by other text, in a continued message, a repeated-start piece and a tool result', { timeout: 60_000 }, async () => {
  const text = (message: string) => ({ sessionID: OPENCODE_TEST_SESSION, assistantMessageID: message, ordinal: 0 });
  const call = { sessionID: OPENCODE_TEST_SESSION, id: 'call_r34b_followed', assistantMessageID: 'msg_r34b_tool' };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: text('msg_r34b_continued') } },
    { event: { type: 'session.text.delta', data: { ...text('msg_r34b_continued'), delta: PIECE } } },
    { event: { type: 'session.text.ended', data: { ...text('msg_r34b_continued'), text: PIECE } } },
    { event: { type: 'session.text.started', data: text('msg_r34b_repeat') } },
    { event: { type: 'session.text.delta', data: { ...text('msg_r34b_repeat'), delta: 'lead ' } } },
    { event: { type: 'session.text.started', data: text('msg_r34b_repeat') } },
    { event: { type: 'session.text.delta', data: { ...text('msg_r34b_repeat'), delta: PIECE } } },
    { event: { type: 'session.tool.input.started', data: { ...call, name: 'read' } } },
    { event: { type: 'session.tool.called', data: { ...call, input: { path: 'notes.txt' }, executed: true } } },
    { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: PIECE }], executed: true, metadata: {} } } },
  ])], credentialValue: KEY } as never, { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: KEY } } } });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Continue'));
    const shown = texts(outputs);
    assert.deepEqual(shown, ['[REDACTED] and more', 'lead ', '[REDACTED] and more', '[REDACTED] and more']);
  } finally {
    await harness.dispose();
  }
});
