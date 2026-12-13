// ------------------------------------------------------------------------------------------------
//                descendantSettlement.test.ts - Native settlement of detached OpenCode descendants (D46, D47)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeAttachHarness, type OpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, until } from './support/harness.js';
import { alive } from './support/processes.js';
import { createTransport } from './support/transport.js';

const root = OPENCODE_TEST_SESSION;
const child = 'ses_detached_control_child';
const grandchild = 'ses_detached_control_grandchild';
const foreign = 'ses_detached_control_foreign';

function started(sessionID: string, parentID: string): readonly OpenCodeRecordedEvent[] {
  return [
    { event: { type: 'session.created', data: { sessionID, parentID, title: sessionID } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
  ];
}

const interruptPath = (id: string) => `/api/session/${id}/interrupt`;
const interrupts = (harness: OpenCodeAttachHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && entry.path.endsWith('/interrupt'))
  .map((entry) => entry.path);
const nativeSettlements = (harness: OpenCodeAttachHarness) => harness.requests()
  .filter((entry) => entry.kind === 'interrupt-settled').map((entry) => entry.sessionID);

async function detached(session: AgentProviderSession, expected: readonly string[] = [child]) {
  const events = await runOpenCodeTurn(session, openCodeTurn('Delegate and finish the root turn'));
  assert.deepEqual(ofType(events, 'turn.completed').map(({ payload }) => payload.outcome), ['completed']);
  const nodes = ofType(events, 'collaboration.updated').map(({ payload }) => payload.node);
  assert.deepEqual(nodes.map((node) => [node.title, node.status]), expected.map((id) => [id, 'running']));
  assert.equal(session.collaboration.kind, 'supported');
  return { collaboration: session.collaboration, childId: nodes[0]!.collaborationId };
}

test('an attached close waits for every running descendant after the root finished', { timeout: 25_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ interruptSettleMs: 300, events: [openCodeSyntheticTurn([
    ...started(child, root), ...started(grandchild, child), ...started(foreign, 'ses_unrelated_root'),
  ])] });
  try {
    const session = await harness.createSession();
    await detached(session, [child, grandchild]);
    const first = session.close({ reason: 'shutdown' });
    await Promise.all([first, session.close({ reason: 'shutdown' })]);
    assert.deepEqual(interrupts(harness).sort(), [interruptPath(child), interruptPath(grandchild)].sort());
    assert.deepEqual(nativeSettlements(harness).sort(), [child, grandchild].sort());
  } finally {
    await harness.dispose();
  }
});

test('an attached close with only an interrupt acknowledgment interrupts the detached child again until OpenCode settles it', { timeout: 25_000 }, async () => {
  let acknowledged = false;
  const transport = createTransport({ respond(answer) {
    if (answer.path !== interruptPath(child) || acknowledged) return undefined;
    // The first call's 200 arrives while OpenCode still owns the drain.
    acknowledged = true;
    return { status: 200, text: '{"interrupted":true}', contentType: 'application/json' };
  } });
  const harness = await createOpenCodeAttachHarness({ notInterrupted: 1, interruptSettleMs: 200,
    events: [openCodeSyntheticTurn(started(child, root))] }, { options: { fetch: transport.fetch } });
  try {
    const session = await harness.createSession();
    await detached(session);
    // Close tries an unconfirmed interrupt again until its deadline (item 7).
    await session.close({ reason: 'shutdown' });
    assert.deepEqual(interrupts(harness), [interruptPath(child), interruptPath(child)]);
    assert.deepEqual(nativeSettlements(harness), [child]);
  } finally {
    await harness.dispose();
  }
});

for (const evidence of ['stream', 'http'] as const) {
  test(`simultaneous stops of a detached child join and settle from native ${evidence} evidence`, { timeout: 25_000 }, async () => {
    const terminal: OpenCodeRecordedEvent = { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: child } } };
    const harness = await createOpenCodeAttachHarness({ interruptSettleMs: 300,
      events: [[...openCodeSyntheticTurn(started(child, root)), ...(evidence === 'stream' ? [terminal] : [])]] },
    evidence === 'stream' ? { options: { fetch: createTransport({ respond(answer) {
      if (answer.path === '/api/session/active') return { status: 404, text: '{}', contentType: 'application/json' };
      return undefined;
    } }).fetch } } : {});
    try {
      const session = await harness.createSession();
      const { childId, collaboration } = await detached(session);
      const control = { action: 'stop', collaborationId: childId, reason: 'user_requested' } as const;
      const [first, repeated] = await Promise.all([collaboration.controlCollaboration({ control }), collaboration.controlCollaboration({ control })]);
      assert.deepEqual([first.collaborationId, first.status, first.outcome], [childId, 'canceled', { kind: 'canceled', reason: 'other' }]);
      assert.deepEqual(repeated, first);
      assert.deepEqual(await collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: childId } }), first);
      assert.deepEqual(interrupts(harness), [interruptPath(child)]);
      assert.deepEqual(nativeSettlements(harness), [child]);
    } finally {
      await harness.dispose();
    }
  });
}

test('an attached close joins a detached child stop already dispatched', { timeout: 25_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ interruptSettleMs: 300,
    events: [openCodeSyntheticTurn(started(child, root))] });
  try {
    const session = await harness.createSession();
    const { childId, collaboration } = await detached(session);
    const stop = collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: childId, reason: 'user_requested' } });
    await until(() => interrupts(harness).length === 1, 'the child interrupt');
    const [terminal] = await Promise.all([stop, session.close({ reason: 'shutdown' })]);
    assert.deepEqual([terminal.collaborationId, terminal.status, terminal.outcome], [childId, 'canceled', { kind: 'canceled', reason: 'other' }]);
    assert.deepEqual(interrupts(harness), [interruptPath(child)]);
    assert.deepEqual(nativeSettlements(harness), [child]);
  } finally {
    await harness.dispose();
  }
});

test('an attached close finds a running descendant whose start was not visible on the event stream', { timeout: 25_000 }, async () => {
  const transport = createTransport({ event(event) {
    const data = event.data;
    if (!data || typeof data !== 'object' || !('sessionID' in data) || data.sessionID !== child) return [];
    const hidden = event.type;
    event.type = 'test.withheld';
    return [hidden];
  } });
  const harness = await createOpenCodeAttachHarness({ interruptSettleMs: 200,
    events: [openCodeSyntheticTurn(started(child, root))] }, { options: { fetch: transport.fetch } });
  try {
    const session = await harness.createSession();
    const events = await runOpenCodeTurn(session, openCodeTurn('Delegate and finish'));
    assert.deepEqual([ofType(events, 'turn.completed').map(({ payload }) => payload.outcome), ofType(events, 'collaboration.updated')], [['completed'], []]);
    await session.close({ reason: 'shutdown' });
    assert.deepEqual(transport.replaced, ['session.created', 'session.execution.started']);
    assert.deepEqual(transport.answers.filter((answer) => answer.path === `/api/session/${child}`).map((answer) => [answer.method, answer.status]), [['GET', 200]]);
    assert.deepEqual(interrupts(harness), [interruptPath(child)]);
    assert.deepEqual(nativeSettlements(harness), [child]);
  } finally {
    await harness.dispose();
  }
});

function disconnectableEvents() {
  let dropEvents: (() => void) | undefined;
  const observed = createTransport({}, async (input, init) => {
    const response = await fetch(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname !== '/api/event' || !response.body) return response;
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        dropEvents = () => {
          controller.error(new Error('The event stream disconnected'));
          void reader.cancel();
        };
      },
      async pull(controller) {
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(body, { status: response.status, headers: response.headers });
  });
  return { observed, disconnect() { assert.ok(dropEvents); dropEvents(); } };
}

test('connection teardown settles a detached collaboration even with no turn to publish its end', { timeout: 25_000 }, async () => {
  const { observed, disconnect } = disconnectableEvents();
  const harness = await createOpenCodeAttachHarness({ interruptSettleMs: 200,
    events: [openCodeSyntheticTurn(started(child, root))] }, { options: { fetch: observed.fetch } });
  try {
    const session = await harness.createSession();
    const { childId, collaboration } = await detached(session);
    disconnect();
    await until(() => observed.answers.some((answer) => answer.path === `/api/session/${child}/form`), 'teardown to reconcile the settled child');
    assert.deepEqual(interrupts(harness), [interruptPath(child)]);
    assert.deepEqual(nativeSettlements(harness), [child]);
    const node = await collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: childId } });
    assert.deepEqual([node.collaborationId, node.status, node.outcome], [childId, 'canceled', { kind: 'canceled', reason: 'other' }]);
  } finally {
    await harness.dispose();
  }
});

for (const finished of [false, true]) {
  test(`a spawned server exit settles a detached child ${finished ? 'with its unread native success' : 'still running with reason shutdown'}`,
    { timeout: 25_000 }, async () => {
      const { observed, disconnect } = disconnectableEvents();
      const end: OpenCodeRecordedEvent = { event: { type: 'session.execution.succeeded', data: { sessionID: child } } };
      const marker = 'test.after_child_events';
      const turn = [...openCodeSyntheticTurn(started(child, root)), ...(finished ? [end] : []),
        { event: { type: marker, data: { sessionID: child } } }];
      let passedChildEvents = false;
      const harness = await createOpenCodeHarness({ events: [turn] }, { options: { fetch: observed.fetch,
        onDiagnostic: (diagnostic) => { if (diagnostic.eventType === marker) passedChildEvents = true; } } });
      try {
        const session = await harness.createSession();
        const { childId, collaboration } = await detached(session);
        const pid: unknown = harness.requests().findLast((entry) => entry.kind === 'launch')?.pid;
        assert.ok(typeof pid === 'number');
        await until(() => passedChildEvents, 'the event stream to pass the child events');
        disconnect();
        await until(() => !alive(pid), 'the owned process to stop');
        const inspect = () => collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: childId } });
        let node = await inspect();
        for (let attempt = 0; node.status === 'running' && attempt < 400; attempt += 1) {
          await delay(10);
          node = await inspect();
        }
        assert.deepEqual([node.collaborationId, node.status, node.outcome], finished
          ? [childId, 'completed', { kind: 'completed' }] : [childId, 'canceled', { kind: 'canceled', reason: 'shutdown' }]);
        assert.deepEqual(harness.requests().filter((entry) => entry.method === 'POST' && entry.path?.endsWith('/interrupt')), []);
      } finally {
        await harness.dispose();
      }
    });
}
