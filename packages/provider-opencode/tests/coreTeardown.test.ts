// ------------------------------------------------------------------------------------------------
//                coreTeardown.test.ts - An attached close resolves only once OpenCode settled everything (R1, R3, D47)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent, OpenCodeScriptedScenario } from '../src/testing/index.js';
import { createOpenCodeAttachHarness, type OpenCodeAttachHarness } from './support/attachHarness.js';
import { openCodeResumableSession, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, until } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const CHILD = 'ses_core_unresolved_child';
const FAILURES = 3;
const DROP = { dropStream: true };

const enqueued = (inboxID: string, gate = 'prompt', type = 'user'): OpenCodeRecordedEvent =>
  ({ gate, event: { type: 'session.inbox.enqueued', data: { inboxID, sessionID, item: { type } } } });
/** A turn OpenCode is running: its prompt delivered and its answer started. */
const running = (inboxID: string): OpenCodeRecordedEvent[] => [enqueued(inboxID),
  { event: { type: 'session.execution.started', data: { sessionID } } },
  { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID } } },
  { event: { type: 'session.text.started', data: { sessionID, assistantMessageID: `${inboxID}_text`, ordinal: 0 } } }];

const calls = (harness: OpenCodeAttachHarness, method: string, suffix: string) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === method && entry.path.endsWith(suffix)).length;

async function untilAnswering(session: AgentProviderSession) {
  const outputs = session.startTurn(openCodeTurn('Work')).outputs[Symbol.asyncIterator]();
  for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
    if (next.value.kind === 'event' && next.value.event.type === 'item.started') return outputs;
  }
  return assert.fail('the turn ended before OpenCode started answering');
}

async function failedTurn(session: AgentProviderSession): Promise<void> {
  await assert.rejects(runOpenCodeTurn(session, openCodeTurn('Work')), { name: 'ProviderTurnUncertaintyError' });
}

const listed = (failure: Partial<OpenCodeScriptedScenario>): OpenCodeScriptedScenario => ({ ...failure,
  sessions: openCodeResumableSession(), pendingRequests: [{ kind: 'permission', id: 'per_core_listed', sessionID }],
  events: [[...running('msg_core_listed').slice(0, 3), DROP]] });

const CASES: readonly Readonly<{
  obligation: string;
  scenario: OpenCodeScriptedScenario;
  resume?: boolean;
  /** Runs the session until OpenCode holds the obligation. */
  leave: (session: AgentProviderSession, harness: OpenCodeAttachHarness) => Promise<unknown>;
  /** The call that settles it, and how many OpenCode received once it confirmed. */
  settledBy: readonly [method: string, pathSuffix: string, count: number];
}>[] = [
  { obligation: 'a prompt it accepted and never delivered', leave: failedTurn,
    scenario: { events: [[enqueued('msg_core_prompt'), DROP]], inboxCancelFailures: { msg_core_prompt: FAILURES } },
    settledBy: ['DELETE', '/inbox/msg_core_prompt', FAILURES + 1] },
  { obligation: 'a steer it accepted and never delivered',
    scenario: { steered: true, events: [[...running('msg_core_steered'), { gate: 'steer', ...DROP }]], inboxCancelFailures: { msg_peer_steer: FAILURES } },
    async leave(session) {
      const outputs = await untilAnswering(session);
      assert.equal(session.steering.kind, 'supported');
      if (session.steering.kind !== 'supported') return;
      assert.equal((await session.steering.steerTurn({ turnId: parseAgentTurnId('1'), parts: [{ type: 'text', text: 'Also this' }] })).status,
        'delivery_uncertain', 'the stream failed before OpenCode said what became of it');
      await assert.rejects((async () => { for (let next = await outputs.next(); !next.done; next = await outputs.next()); })(),
        { name: 'ProviderTurnUncertaintyError' });
    },
    settledBy: ['DELETE', '/inbox/msg_peer_steer', FAILURES + 1] },
  { obligation: 'a manual compaction it accepted and never delivered',
    scenario: { events: [[enqueued('msg_core_compact', 'compact', 'compaction'), DROP]], inboxCancelFailures: { msg_core_compact: FAILURES } },
    async leave(session) {
      assert.equal(session.operations.kind, 'supported');
      if (session.operations.kind !== 'supported') return;
      await assert.rejects(Promise.resolve(session.operations.invokeOperation({ observationTurnId: parseAgentTurnId('compact-observation'),
        invocation: { invocationId: parseAgentOperationInvocationId('compact-1'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] } })));
    },
    settledBy: ['DELETE', '/inbox/msg_core_compact', FAILURES + 1] },
  { obligation: 'an execution it is running and answers it did not interrupt', leave: untilAnswering,
    scenario: { notInterrupted: 1,
      events: [[...running('msg_core_running'), { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } }]] },
    settledBy: ['POST', '/interrupt', 2] },
  { obligation: 'a request it held before the provider attached, while its pending lists answer 503', resume: true, leave: failedTurn,
    scenario: listed({ pendingListFailures: FAILURES }), settledBy: ['POST', '/permission/per_core_listed/reply', 1] },
  { obligation: 'a request it held before the provider attached, while its pending lists are malformed', resume: true, leave: failedTurn,
    scenario: listed({ malformedPendingLists: FAILURES }), settledBy: ['POST', '/permission/per_core_listed/reply', 1] },
  { obligation: 'a request from a subagent whose ancestry it has not answered',
    scenario: { sessions: { [CHILD]: { id: CHILD, parentID: sessionID } }, unlisted: [CHILD], sessionLookupFailures: { [CHILD]: 8 },
      events: [[...running('msg_core_child'),
        { event: { type: 'permission.asked', data: { id: 'per_core_child', sessionID: CHILD, action: 'shell', resources: ['ls'], save: [] } } }]] },
    async leave(session, harness) {
      await untilAnswering(session);
      await until(() => harness.requests().some((entry) => entry.path === `/api/session/${CHILD}`), 'the provider to ask where the subagent belongs');
    },
    settledBy: ['POST', '/permission/per_core_child/reply', 1] },
];

// Close tries a step OpenCode failed again within its deadline (item 7, round 35), so it may resolve at once: what
// matters is that it resolves only once OpenCode confirmed, the settling call made as often as OpenCode needed.
for (const entry of CASES) {
  test(`an attached close does not resolve while OpenCode has not settled ${entry.obligation}, and resolves once it has`, { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeAttachHarness(entry.scenario);
    try {
      const session = entry.resume ? await harness.resumeSession() : await harness.createSession();
      await entry.leave(session, harness);
      let rejected = 0;
      for (;;) {
        try {
          await session.close({ reason: 'shutdown' });
          break;
        } catch {
          rejected += 1;
          assert.ok(rejected < 12, 'the close never resolved');
        }
      }
      const [method, suffix, count] = entry.settledBy;
      const path = suffix === '/inbox/msg_core_compact'
        ? `/inbox/${harness.requests().find((request) => request.path?.endsWith('/compact'))?.body.id}` : suffix;
      assert.equal(calls(harness, method, path), count, 'the close resolved as soon as OpenCode confirmed, not before');
    } finally {
      await harness.dispose();
    }
  });
}

const BETWEEN = 'ses_core_between_child';

test('the next turn prompts only after OpenCode took the reject that a connection lost between turns could not deliver', { timeout: 30_000 }, async () => {
  // A subagent asks after the turn ended, then the stream drops. OpenCode answers its pending lists slowly, so the next turn
  // starts while the lost connection's release is still asking.
  const harness = await createOpenCodeAttachHarness({ replyFailures: { per_core_between: 1 }, pendingListDelayMs: 300, events: [[
    ...running('msg_core_first'),
    { event: { type: 'session.created', data: { sessionID: BETWEEN, parentID: sessionID, title: 'Keep going' } } },
    { event: { type: 'session.execution.started', data: { sessionID: BETWEEN } } },
    { event: { type: 'session.execution.succeeded', data: { sessionID } } },
    { event: { type: 'permission.asked', data: { id: 'per_core_between', sessionID: BETWEEN, action: 'shell', resources: ['ls'], save: [] } } },
    DROP,
  ], openCodeSyntheticTurn([], 'msg_core_next')] });
  const replies = () => calls(harness, 'POST', '/permission/per_core_between/reply');
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Work'));
    await until(() => replies() > 0, 'the lost connection\'s release to try the reject');
    const last = (await runOpenCodeTurn(session, openCodeTurn('Again', '2'))).at(-1);
    assert.ok(last?.type === 'turn.completed' && last.payload.outcome === 'completed');
    const order = harness.requests().filter((entry) => entry.kind === 'request' && entry.method === 'POST'
      && (entry.path.endsWith('/prompt') || entry.path.endsWith('/permission/per_core_between/reply'))).map((entry) => entry.path.split('/').at(-1));
    assert.deepEqual(order, ['prompt', 'reply', 'reply', 'prompt']);
  } finally {
    await harness.dispose();
  }
});

test('an attached close waits for OpenCode to end the execution it interrupted, not for the interrupt\'s acknowledgment', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ interruptSettleMs: 400,
    events: [[...running('msg_core_settling'), { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } }]] });
  try {
    const session = await harness.createSession();
    await untilAnswering(session);
    await session.close({ reason: 'shutdown' });
    assert.ok(harness.requests().some((entry) => entry.kind === 'interrupt-settled'), 'the close resolved before OpenCode ended the execution');
    assert.equal(calls(harness, 'POST', '/interrupt'), 1);
  } finally {
    await harness.dispose();
  }
});

const STEERED_CHILD = 'ses_core_steered_child';

test('an attached close cancels a subagent steer OpenCode still holds in that subagent\'s own inbox', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ steered: true, inboxCancelEvents: true, events: [[...running('msg_core_child_steer'),
    { event: { type: 'session.created', data: { sessionID: STEERED_CHILD, parentID: sessionID, title: 'Count slowly' } } },
    { event: { type: 'session.execution.started', data: { sessionID: STEERED_CHILD } } },
    { gate: 'steer', event: { type: 'session.inbox.enqueued', data: { sessionID: STEERED_CHILD, inboxID: 'msg_peer_steer', item: { type: 'user' } } } },
    { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } },
  ]] });
  try {
    const session = await harness.createSession();
    const collaboration = session.collaboration;
    if (collaboration.kind !== 'supported') assert.fail('collaboration is offered');
    const outputs = session.startTurn(openCodeTurn('Delegate')).outputs[Symbol.asyncIterator]();
    let collaborationId: string | undefined;
    while (collaborationId === undefined) {
      const next = await outputs.next();
      if (next.done) assert.fail('the turn ended before its subagent ran');
      if (next.value.kind === 'event' && next.value.event.type === 'collaboration.updated') collaborationId = next.value.event.payload.node.collaborationId;
    }
    const steered = Promise.resolve(collaboration.controlCollaboration({ control: { action: 'steer', collaborationId: collaborationId as never,
      parts: [{ type: 'text', text: 'Count faster' }] } })).then(() => 'reported', () => 'refused');
    await until(() => harness.requests().some((entry) => entry.path === `/api/session/${STEERED_CHILD}/prompt`), 'OpenCode to admit the steer');
    for (let attempt = 0; ; attempt += 1) {
      try {
        await session.close({ reason: 'shutdown' });
        break;
      } catch {
        assert.ok(attempt < 5, 'the close never resolved');
      }
    }
    const cancelled = harness.requests().filter((entry) => entry.kind === 'request' && entry.method === 'DELETE' && entry.path.endsWith('/inbox/msg_peer_steer'));
    assert.deepEqual(cancelled.map((entry) => entry.path), [`/api/session/${STEERED_CHILD}/inbox/msg_peer_steer`]);
    assert.equal(await steered, 'refused', 'OpenCode cancelled the steer undelivered');
    void outputs.return?.();
  } finally {
    await harness.dispose();
  }
});

test('disposing the instance closes again a session whose close OpenCode did not confirm', { timeout: 30_000 }, async () => {
  // OpenCode fails every interrupt through the first close's whole deadline (1 s), which close tries again until then.
  let failing = true;
  const harness = await createOpenCodeAttachHarness({
    events: [[...running('msg_core_dispose'), { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } }]] }, { options: {
    limits: { serverStartTimeoutMs: 500 },
    async fetch(url, init) {
      if (failing && init?.method === 'POST' && new URL(String(url)).pathname.endsWith('/interrupt')) {
        return new Response(JSON.stringify({ error: 'interrupt failed' }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
      return globalThis.fetch(url, init);
    } } });
  try {
    const session = await harness.createSession();
    await untilAnswering(session);
    await assert.rejects(Promise.resolve(session.close({ reason: 'shutdown' })));
    failing = false;
    await harness.instance.dispose();
    assert.equal(calls(harness, 'POST', '/interrupt'), 1, 'disposal retried the close, and OpenCode took the interrupt');
  } finally {
    await harness.dispose();
  }
});
