// ------------------------------------------------------------------------------------------------
//                retryAttempts.test.ts - A model call OpenCode retries ends the failed attempt's values, never its items (D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentItemStatus } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeTurn, OPENCODE_TEST_KEY as KEY, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const part = { assistantMessageID: 'msg_retry_0001', ordinal: 0 };
const native = (type: string, data: Readonly<Record<string, unknown>>): OpenCodeRecordedEvent => ({ event: { type, data: { sessionID, ...data } } });
const attempt = `Here is the key: ${KEY.slice(0, 30)}`;
const regenerated = ' Here is the key: (regenerated)';

/** A delivered prompt whose model call streams 30 of the key's 34 characters, then fails, and OpenCode retries it in the same message. */
const retried: readonly OpenCodeRecordedEvent[] = [
  { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: 'msg_retry_inbox', sessionID, item: { type: 'user', payload: { text: 'go' } } } } },
  native('session.execution.started', {}),
  native('session.inbox.delivered', { inboxID: 'msg_retry_inbox' }),
  native('session.text.started', part),
  native('session.text.delta', { ...part, delta: attempt }),
  native('session.retry.scheduled', { assistantMessageID: part.assistantMessageID, attempt: 1, at: 0, error: { type: 'provider', status: 529 } }),
];

async function turn(ending: readonly OpenCodeRecordedEvent[]): Promise<readonly AgentEvent[]> {
  const harness = await createOpenCodeHarness({ events: [[...retried, ...ending]] });
  try {
    return await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
  } finally {
    await harness.dispose();
  }
}

/** Each assistant item's published text and the statuses it ended with; no text may follow its end. */
function messages(events: readonly AgentEvent[]) {
  const items = new Map<string, { text: string; ended: AgentItemStatus[] }>();
  for (const event of events) {
    if (event.type === 'item.started' && event.payload.itemKind === 'assistant_message') items.set(event.payload.itemId, { text: '', ended: [] });
    if (event.type === 'content.delta' && items.has(event.payload.itemId)) {
      const item = items.get(event.payload.itemId)!;
      assert.deepEqual(item.ended, [], `${event.payload.itemId} published text after it ended`);
      item.text += event.payload.delta;
    }
    if (event.type === 'item.completed' && items.has(event.payload.itemId)) items.get(event.payload.itemId)!.ended.push(event.payload.status);
  }
  return [...items.values()];
}

const outcome = (events: readonly AgentEvent[]) => {
  const last = events.at(-1);
  return last?.type === 'turn.completed' ? last.payload.outcome : undefined;
};

test('a retry mid-item ends the attempt\'s value, not its item: the regenerated text continues the item, and OpenCode\'s ended text completes it once', async () => {
  const events = await turn([
    native('session.text.delta', { ...part, delta: regenerated }),
    native('session.text.ended', { ...part, text: `${attempt}${regenerated}` }),
    native('session.execution.succeeded', {}),
  ]);
  assert.deepEqual(messages(events), [{ text: `Here is the key: [REDACTED]${regenerated}`, ended: ['completed'] }]);
  assert.equal(outcome(events), 'completed');
});

test('a retry that then fails leaves the item open until OpenCode fails the execution, which ends it failed, never completed', async () => {
  const events = await turn([
    native('session.step.failed', { assistantMessageID: part.assistantMessageID, error: { type: 'provider', message: 'Overloaded' } }),
    native('session.execution.failed', { error: { type: 'provider.error' } }),
  ]);
  assert.deepEqual(messages(events), [{ text: 'Here is the key: [REDACTED]', ended: ['failed'] }]);
  assert.equal(outcome(events), 'failed');
});
