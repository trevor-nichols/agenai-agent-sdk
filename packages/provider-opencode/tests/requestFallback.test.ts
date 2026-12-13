// ------------------------------------------------------------------------------------------------
//                requestFallback.test.ts - Native approvals stay answerable when their subject cannot carry the request
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, select } from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';

const sessionID = OPENCODE_TEST_SESSION;
const call = { sessionID, assistantMessageID: 'msg_request_subject', id: 'call_request_subject' };
const id = 'per_request_subject';
const permission: OpenCodeRecordedEvent = { event: { type: 'permission.asked', data: {
  id, sessionID, action: 'read', resources: ['notes.md'], save: ['*.md'], source: { type: 'tool', id: call.id, messageID: call.assistantMessageID },
} } };
const settled: OpenCodeRecordedEvent = { gate: `permission:${id}`, event: {
  type: 'permission.replied', data: { requestID: id, sessionID, reply: 'always' },
} };

// The echoed case: OpenCode's echo of the answer and its execution's end reach the provider before the reply's own answer.
for (const [mode, reply] of [['ended tool', undefined], ['ended tool, OpenCode echoing the answer and ending first', 'echo_then_ended'],
  ['refused publication', undefined]] as const) {
  test(`an approval still opens with a live subject and native choices after ${mode}`, async () => {
    const ended = mode !== 'refused publication';
    const toolEvents: readonly OpenCodeRecordedEvent[] = ended ? [
      { event: { type: 'session.tool.input.started', data: { ...call, name: 'read' } } },
      { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: 'done' }], metadata: {} } } },
    ] : [];
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([...toolEvents, permission, settled])],
      ...(reply ? { replies: { [id]: reply } } : {}) } as never,
      mode === 'refused publication' ? { options: { displayPolicy(value, { kind, field }) {
        if (kind === 'display' && field === 'display' && value === 'Allow once') throw new Error('Cannot display this approval');
        return value;
      } } } : {});
    try {
      const execution = (await harness.createSession()).startTurn(openCodeTurn('Read'));
      const seen: AgentEvent[] = [];
      const replies = () => harness.requests().filter((entry) => entry.path?.endsWith(`/permission/${id}/reply`)).map((entry) => entry.body?.decision);
      let subjectId: string | undefined;
      for await (const output of execution.outputs) {
        if (output.kind !== 'event') continue;
        const { event } = output;
        if (event.type === 'request.opened') {
          const { request } = event.payload;
          assert.ok(request.requestKind === 'approval' && request.subject.kind !== 'plan');
          assert.equal(event.providerRefs?.itemId, call.id);
          assert.equal(event.providerRefs?.requestId, id);
          assert.deepEqual(request.options.map(({ optionId }) => optionId), ['once', 'always', 'reject']);
          subjectId = request.subject.itemId;
          const mark = seen.at(-1);
          const started = seen.find((prior) => prior.type === 'item.started' && prior.payload.itemId === subjectId);
          assert.ok(started?.type === 'item.started');
          assert.equal(started.payload.status, 'in_progress');
          assert.equal(request.prompt, 'OpenCode asks for permission to use read: notes.md');
          if (mode === 'refused publication') {
            // A label the policy fails on keeps its option, with the fixed content-free label; nothing else changes.
            assert.deepEqual(request.options.map(({ label }) => label), ['[REDACTED]', 'Always allow', 'Reject']);
            assert.notEqual(mark?.type, 'runtime.warning');
          } else {
            assert.ok(mark?.type === 'runtime.warning');
            assert.equal(mark.payload.code, 'opencode_permission_display_altered');
            assert.match(mark.payload.message, /unreadable: subject\)/u);
            assert.deepEqual(mark.providerRefs, event.providerRefs);
          }
          assert.deepEqual(replies(), []);
          assert.equal((await execution.resolveRequest({ resolution: select(request, 'always') })).status, 'delivered');
        }
        seen.push(event);
      }
      assert.deepEqual(replies(), ['always']);
      assert.ok(subjectId);
      // Without tool events OpenCode never reports the call's end, so the turn's end closes it, as it would with no policy.
      assert.deepEqual(seen.flatMap((event) => event.type === 'item.completed' && event.payload.itemId === subjectId ? [event.payload.status] : []),
        [ended ? 'completed' : 'failed'], JSON.stringify(seen.map((event) => [event.type,
          'itemId' in event.payload ? event.payload.itemId : '', 'status' in event.payload ? event.payload.status : ''])));
      assert.equal(seen.at(-1)?.type, 'turn.completed');
    } finally {
      await harness.dispose();
    }
  });
}

test('a native ask without a reply identity reports a content-free diagnostic and does not write an answer', async () => {
  const diagnostics: unknown[] = [];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'permission.asked', data: { sessionID, action: 'this action cannot be replied to' } } },
    permission, settled,
  ])] }, { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const execution = (await harness.createSession()).startTurn(openCodeTurn('Read'));
    const opened: unknown[] = [];
    for await (const output of execution.outputs) {
      if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
      opened.push(output.event.providerRefs?.requestId);
      assert.equal((await execution.resolveRequest({ resolution: select(output.event.payload.request, 'always') })).status, 'delivered');
    }
    assert.deepEqual(opened, [id]);
    assert.deepEqual(diagnostics, [{ reasonCode: 'opencode_request_unreadable', exitCode: null, signal: null, stderrBytes: 0 }]);
    assert.deepEqual(harness.requests().filter((entry) => entry.path?.includes('/permission/') && entry.method === 'POST')
      .map((entry) => [entry.path.split('/').at(-2), entry.body?.decision]), [[id, 'always']]);
  } finally {
    await harness.dispose();
  }
});

for (const [end, attributed] of [['session.execution.succeeded', true], ['session.deleted', false]] as const) {
  test(`a session's ${end} withdraws its pending approval before the next application decision`, async () => {
    const child = 'ses_request_ends';
    const childRequest = 'per_child_ends';
    const marker = { ...call, id: 'call_after_child', name: 'read' };
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
      ...(attributed ? [{ event: { type: 'session.created', data: { sessionID: child, parentID: sessionID } } }] : []),
      { event: { type: 'session.execution.started', data: { sessionID: child } } },
      { event: { type: 'permission.asked', data: { id: childRequest, sessionID: child, action: 'shell', resources: ['echo child'], save: [] } } },
      { event: { type: end, data: { sessionID: child } } },
      { event: { type: 'session.tool.input.started', data: marker } },
      permission, settled,
      { event: { type: 'session.tool.success', data: { ...marker, content: [] } } },
    ])], ...(attributed ? {} : { sessions: { [child]: { id: child } } }), droppedRequests: [childRequest] });
    try {
      const execution = (await harness.createSession()).startTurn(openCodeTurn('Read'));
      const history: unknown[] = [];
      const replies = () => harness.requests().filter((entry) => entry.path?.includes('/permission/') && entry.method === 'POST')
        .map((entry) => [entry.path.split('/').at(-2), entry.body?.decision]);
      for await (const output of execution.outputs) {
        if (output.kind !== 'event') continue;
        const { event } = output;
        if (event.type === 'request.unavailable') history.push([event.providerRefs?.requestId, event.payload.reason]);
        if (event.type === 'item.started' && event.providerRefs?.itemId === marker.id) {
          assert.deepEqual(history, [[childRequest, 'opened'], [childRequest, 'withdrawn']]);
          assert.deepEqual(replies(), []);
        }
        if (event.type !== 'request.opened') continue;
        history.push([event.providerRefs?.requestId, 'opened']);
        if (event.providerRefs?.requestId === id) {
          assert.equal((await execution.resolveRequest({ resolution: select(event.payload.request, 'always') })).status, 'delivered');
        }
      }
      assert.deepEqual(history, [[childRequest, 'opened'], [childRequest, 'withdrawn'], [id, 'opened']]);
      assert.deepEqual(replies(), [[id, 'always']]);
    } finally {
      await harness.dispose();
    }
  });
}
