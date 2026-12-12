// ------------------------------------------------------------------------------------------------
//                turnItemClosure.test.ts - Every item a turn starts ends before the turn does, on every exit
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentItemStatus } from '@agen-ai/agent-protocol';
import type { AgentProviderSession, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import type { OpenCodeProviderOptions } from '../src/node/index.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const message = { sessionID, assistantMessageID: 'msg_closure_0001', ordinal: 0 };
const shell = { sessionID, assistantMessageID: 'msg_closure_0001', id: 'call_closure_shell' };

/** A delivered prompt that leaves an assistant message, a shell call and an automatic compaction running. */
const running: readonly OpenCodeRecordedEvent[] = [
  { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: 'msg_closure_inbox', sessionID, item: { type: 'user', payload: { text: 'go' } } } } },
  { event: { type: 'session.execution.started', data: { sessionID } } },
  { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: 'msg_closure_inbox' } } },
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: 'Working on it' } } },
  { event: { type: 'session.tool.input.started', data: { ...shell, name: 'shell' } } },
  { event: { type: 'session.tool.called', data: { ...shell, input: { command: 'sleep 60' } } } },
  { event: { type: 'session.compaction.started', data: { sessionID, reason: 'auto' } } },
];

/** Waits for a client action this test never takes, so OpenCode stays mid-turn. */
const held: OpenCodeRecordedEvent = { gate: 'never', event: { type: 'session.execution.succeeded', data: { sessionID } } };

/**
 * Application callbacks under which mapping one event fails: the clock fails once, as an application's may, for the
 * event after the one whose command the display policy is shown (a policy's own throw only refuses its text).
 */
function failingClock(): Pick<OpenCodeProviderOptions, 'displayPolicy' | 'now'> {
  let armed = false;
  return {
    displayPolicy: (value) => {
      if (value.includes('the-clock-fails-next')) armed = true;
      return value;
    },
    now: () => {
      if (!armed) return new Date();
      armed = false;
      throw new Error('application clock failed');
    },
  };
}

type Act = (session: AgentProviderSession, execution: AgentProviderTurnExecution) => void;

async function drive(ending: readonly (OpenCodeRecordedEvent | Readonly<Record<string, unknown>>)[], input: { act?: Act; clockFails?: true } = {}) {
  const harness = await createOpenCodeHarness({ events: [[...running, ...ending]] }, input.clockFails ? { options: failingClock() } : {});
  try {
    const session = await harness.createSession();
    const execution = session.startTurn(openCodeTurn('Work'));
    const events: AgentEvent[] = [];
    let failure: unknown;
    try {
      for await (const output of execution.outputs) {
        if (output.kind !== 'event') continue;
        events.push(output.event);
        if (output.event.type === 'item.started' && output.event.payload.itemKind === 'context_compaction') input.act?.(session, execution);
      }
    } catch (error) {
      failure = error;
    }
    return { events, failure: failure instanceof Error ? failure.name : undefined };
  } finally {
    await harness.dispose();
  }
}

/** Each started item's final status by kind; an item that never ended reads `open`. */
function endings(events: readonly AgentEvent[]): Readonly<Record<string, AgentItemStatus | 'open'>> {
  const kinds = new Map<string, string>();
  const ended = new Map<string, AgentItemStatus>();
  for (const event of events) {
    if (event.type === 'item.started') kinds.set(event.payload.itemId, event.payload.itemKind);
    if (event.type === 'item.completed') {
      assert.ok(!ended.has(event.payload.itemId), `${event.payload.itemId} ended twice`);
      ended.set(event.payload.itemId, event.payload.status);
    }
  }
  return Object.fromEntries([...kinds].map(([itemId, kind]) => [kind, ended.get(itemId) ?? 'open']));
}

const outcome = (events: readonly AgentEvent[]) => {
  const last = events.at(-1);
  return last?.type === 'turn.completed' ? last.payload.outcome : undefined;
};

/** Requests the application was shown, and whether each was withdrawn for it before any of the turn's items ended. */
function requests(events: readonly AgentEvent[]) {
  const firstEnd = events.findIndex((event) => event.type === 'item.completed');
  const withdrawn = new Set(events.flatMap((event, index) => event.type === 'request.unavailable' && (firstEnd < 0 || index < firstEnd)
    ? [event.payload.requestId] : []));
  return events.flatMap((event) => event.type === 'request.opened' ? [withdrawn.has(event.payload.request.requestId)] : []);
}

const all = (status: AgentItemStatus) => ({ assistant_message: status, command_execution: status, context_compaction: status });

const cases: readonly Readonly<{
  exit: string;
  ending: readonly (OpenCodeRecordedEvent | Readonly<Record<string, unknown>>)[];
  act?: Act;
  clockFails?: true;
  failure?: string;
  outcome?: string;
  items: Readonly<Record<string, AgentItemStatus | 'open'>>;
  /** Per request shown: withdrawn before the first item ended. */
  shown?: readonly boolean[];
}>[] = [
  { exit: 'the event stream drops', ending: [{ dropStream: true }], failure: 'ProviderTurnUncertaintyError', items: all('failed') },
  { exit: 'the event stream drops while the shell call waits for permission', failure: 'ProviderTurnUncertaintyError', items: all('failed'), shown: [true],
    ending: [{ event: { type: 'permission.asked', data: { id: 'per_closure_shell', sessionID, action: 'shell', resources: ['sleep 60'], save: [],
      source: { type: 'tool', messageID: shell.assistantMessageID, id: shell.id } } } }, { dropStream: true }] },
  { exit: 'the event stream drops while a subagent\'s tool waits for permission', failure: 'ProviderTurnUncertaintyError',
    items: { ...all('failed'), dynamic_tool_call: 'failed' }, shown: [true],
    ending: [
      { event: { type: 'session.created', data: { sessionID: 'ses_closure_child00001', parentID: sessionID, title: 'Look outside' } } },
      { event: { type: 'permission.asked', data: { id: 'per_closure_child', sessionID: 'ses_closure_child00001', action: 'external_directory',
        resources: ['/tmp/*'], save: [], source: { type: 'tool', messageID: 'msg_closure_child', id: 'call_closure_child' } } } },
      { dropStream: true },
    ] },
  { exit: 'mapping an event fails', clockFails: true, failure: 'ProviderTurnUncertaintyError', items: all('failed'),
    ending: [{ event: { type: 'session.tool.called', data: { ...shell, input: { command: 'echo the-clock-fails-next' } } } },
      { event: { type: 'session.text.delta', data: { ...message, delta: ' still' } } }, held] },
  { exit: 'the turn is interrupted', outcome: 'canceled', items: all('canceled'),
    ending: [{ gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } }],
    act: (session, execution) => {
      if (session.interruption.kind === 'supported') void session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' });
    } },
  { exit: 'OpenCode fails the execution', outcome: 'failed', items: all('failed'),
    ending: [{ event: { type: 'session.execution.failed', data: { sessionID, error: { type: 'provider.error' } } } }] },
  { exit: 'OpenCode withdraws a request it opened', outcome: 'completed', shown: [true],
    items: { ...all('failed'), dynamic_tool_call: 'canceled' },
    ending: [
      { event: { type: 'permission.asked', data: { id: 'per_closure_withdrawn', sessionID, action: 'external_directory', resources: ['/tmp/*'], save: [] } } },
      { event: { type: 'permission.replied', data: { requestID: 'per_closure_withdrawn', sessionID, reply: 'once' } } },
      { event: { type: 'session.execution.succeeded', data: { sessionID } } },
    ] },
];

for (const entry of cases) {
  test(`every item the turn started has ended when ${entry.exit}`, { timeout: 30_000 }, async () => {
    const result = await drive(entry.ending, { ...(entry.act ? { act: entry.act } : {}), ...(entry.clockFails ? { clockFails: true } : {}) });
    assert.deepEqual(endings(result.events), entry.items);
    assert.deepEqual(requests(result.events), entry.shown ?? []);
    assert.equal(result.failure, entry.failure);
    assert.equal(outcome(result.events), entry.outcome);
  });
}
