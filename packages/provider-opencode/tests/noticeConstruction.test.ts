// ------------------------------------------------------------------------------------------------
//                noticeConstruction.test.ts - A notice the display policy refuses while it is built never ends the turn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const REFUSED = 'Checkpoint saved';
const FIXED = 'OpenCode\'s provider could not publish this warning as written.';
const message = { sessionID, assistantMessageID: 'msg_notice_built', ordinal: 0 };
const call = { sessionID, assistantMessageID: 'msg_notice_built', id: 'call_notice_built' };
const policy: ProviderDisplayPolicy = (value) => {
  if (value.includes(REFUSED)) throw new Error('display policy failed');
  return value;
};

const NOTICES = [
  { name: 'a warning toast', code: 'opencode_toast_warning', event: { type: 'tui.toast.show', data: { variant: 'warning', message: REFUSED } } },
  { name: 'an error toast', code: 'opencode_toast_error', event: { type: 'tui.toast.show', data: { variant: 'error', message: REFUSED } } },
  { name: 'a retry notice', code: 'opencode_retry_action', event: { type: 'session.status', data: { sessionID,
    status: { type: 'retry', attempt: 1, message: 'Rate limited', next: 0, action: { title: 'Provider busy', message: REFUSED } } } } },
] as const;
const POSITIONS = ['right after the prompt is delivered', 'inside the assistant message', 'inside a tool call', 'just before the execution ends'];

/** A message and a tool call, with the notice at `position`: that many of the turn's landmarks precede it. */
function body(notice: OpenCodeRecordedEvent, position: number): OpenCodeRecordedEvent[] {
  const at = (index: number) => (index === position ? [notice] : []);
  return [
    ...at(0),
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: 'Working ' } } },
    ...at(1),
    { event: { type: 'session.text.delta', data: { ...message, delta: 'on it.' } } },
    { event: { type: 'session.text.ended', data: { ...message, text: 'Working on it.' } } },
    { event: { type: 'session.tool.input.started', data: { ...call, name: 'read' } } },
    { event: { type: 'session.tool.called', data: { ...call, input: { filePath: 'notes.txt' }, executed: true } } },
    ...at(2),
    { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: 'notes' }], metadata: {}, executed: true } } },
    ...at(3),
  ];
}

/** The assistant message's start, the tool call's start and end, and the turn's end. */
const landmark = (event: AgentEvent) => (event.type === 'item.started' && event.payload.itemKind === 'assistant_message')
  || ((event.type === 'item.started' || event.type === 'item.completed') && event.payload.itemKind === 'dynamic_tool_call')
  || event.type === 'turn.completed';

const CASES: { readonly name: string; readonly run: () => Promise<void> }[] = [];
for (const notice of NOTICES) {
  for (const [position, where] of POSITIONS.entries()) {
    for (const maximumItems of [1, 4_096]) {
      CASES.push({ name: `${notice.name} refused while it is built, ${where}, ${maximumItems} ingress slots`, run: async () => {
        const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(body({ event: notice.event }, position))] },
          { options: { displayPolicy: policy }, ingressLimits: { maximumItems } });
        try {
          const events: AgentEvent[] = [];
          let failure: string | undefined;
          try {
            for await (const output of (await harness.createSession()).startTurn(openCodeTurn('Work')).outputs) {
              if (output.kind === 'event') events.push(output.event);
            }
          } catch (error) {
            failure = error instanceof Error ? error.name : String(error);
          }
          assert.equal(failure, undefined);
          const last = events.at(-1);
          assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : last?.type, 'completed');
          const shown = events.flatMap((event, index) => (event.type === 'runtime.warning' && event.payload.code === notice.code
            ? [{ message: event.payload.message, landmarks: events.slice(0, index).filter(landmark).length }] : []));
          assert.deepEqual(shown, [{ message: FIXED, landmarks: position }], 'the fixed form, where OpenCode sent the notice');
          assert.ok(!JSON.stringify(events).includes(REFUSED), 'nothing the policy refused is published');
        } finally {
          await harness.dispose();
        }
      } });
    }
  }
}

test('the notice matrix has 24 cases', () => assert.equal(CASES.length, 24));
for (const { name, run } of CASES) test(name, { timeout: 60_000 }, run);
