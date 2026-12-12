// ------------------------------------------------------------------------------------------------
//                approvalWaiting.test.ts - Approval display and waiting limits do not write native answers
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentRequest } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, select, type OpenCodeHarness } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const asked = (id: string, resources: readonly string[]): OpenCodeRecordedEvent =>
  ({ event: { type: 'permission.asked', data: { id, sessionID, action: 'shell', resources, save: ['echo *'] } } });
const settled = (id: string): OpenCodeRecordedEvent =>
  ({ gate: `permission:${id}`, event: { type: 'permission.replied', data: { requestID: id, sessionID } } });
const replies = (harness: OpenCodeHarness) => harness.requests().filter((entry) => /\/permission\/[^/]+\/reply$/u.test(entry.path ?? ''))
  .map((entry) => [entry.path.split('/').at(-2), entry.body.decision]);
const finish = (output: AgentProviderOutput | undefined) => {
  assert.ok(output?.kind === 'event' && output.event.type === 'turn.completed');
  assert.equal(output.event.payload.outcome, 'completed');
};

test('a 700-resource approval still opens with every decision when its display mark exceeds the evidence bound', async () => {
  const id = 'per_many_hidden';
  const resources = Array.from({ length: 700 }, (_, index) => `echo ${index}`);
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([asked(id, resources), settled(id)])] }, { options: {
    displayPolicy: (value, { field }) => field === 'permission.resource' && Number(value.slice(5)) % 2 === 1 ? undefined : value,
  } });
  try {
    const execution = (await harness.createSession()).startTurn(openCodeTurn('Review'));
    let previous: AgentProviderOutput | undefined;
    const opened: string[] = [];
    for await (const output of execution.outputs) {
      if (output.kind === 'event' && output.event.type === 'request.opened') {
        const { request } = output.event.payload;
        assert.ok(request.requestKind === 'approval');
        opened.push(String(output.event.providerRefs?.requestId));
        assert.deepEqual(replies(harness), []);
        assert.deepEqual(request.options.map(({ optionId }) => optionId), ['once', 'always', 'reject']);
        assert.equal(request.prompt, `OpenCode asks for permission to use shell: ${resources.filter((_, index) => index % 2 === 0).join(', ')}`);
        assert.ok(previous?.kind === 'event' && previous.event.type === 'runtime.warning');
        assert.equal(previous.event.payload.code, 'opencode_permission_display_altered');
        assert.match(previous.event.payload.message, / and 250 more$/u);
        assert.deepEqual(previous.evidence?.data, { requestId: request.requestId, altered: [],
          hidden: Array.from({ length: 100 }, (_, index) => `resources[${index * 2 + 1}]`), truncated: [], omitted: 250, truncatedLists: ['hidden'] });
        assert.equal((await execution.resolveRequest({ resolution: select(request, 'always') })).status, 'delivered');
      }
      previous = output;
    }
    assert.deepEqual(opened, [id]);
    assert.deepEqual(replies(harness), [[id, 'always']]);
    finish(previous);
  } finally {
    await harness.dispose();
  }
});

test('66 native approvals wait in arrival order while the first is unanswered', async () => {
  const ids = Array.from({ length: 66 }, (_, index) => `per_wait_${index + 1}`);
  const marker = { id: 'call_wait_marker', sessionID, assistantMessageID: 'msg_wait_marker', name: 'read' };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    ...ids.map((id) => asked(id, ['echo ready'])),
    { event: { type: 'session.tool.input.started', data: marker } },
    ...ids.map(settled),
    { event: { type: 'session.tool.success', data: { ...marker, content: [] } } },
  ])] });
  try {
    const execution = (await harness.createSession()).startTurn(openCodeTurn('Approve in order'));
    let first: AgentRequest | undefined;
    let terminal: AgentProviderOutput | undefined;
    const opened: string[] = [];
    const expected = ids.map((id) => [id, 'always']);
    const approve = async (request: AgentRequest) =>
      assert.equal((await execution.resolveRequest({ resolution: select(request, 'always') })).status, 'delivered');
    for await (const output of execution.outputs) {
      terminal = output;
      if (output.kind !== 'event') continue;
      const { event } = output;
      if (event.type === 'item.started' && event.providerRefs?.itemId === marker.id) {
        assert.deepEqual(opened, ids.slice(0, 1));
        assert.deepEqual(replies(harness), []);
        assert.ok(first, 'the first approval is still waiting while OpenCode issues the rest');
        await approve(first);
      }
      if (event.type !== 'request.opened') continue;
      opened.push(String(event.providerRefs?.requestId));
      assert.deepEqual(replies(harness), expected.slice(0, opened.length - 1));
      const { request } = event.payload;
      if (first === undefined) first = request;
      else await approve(request);
    }
    assert.deepEqual(opened, ids);
    assert.deepEqual(replies(harness), expected);
    finish(terminal);
  } finally {
    await harness.dispose();
  }
});

test('the mark message stays within its own bound across several kinds of scope change', async () => {
  const id = 'per_large_mark';
  const resources = Array.from({ length: 900 }, (_, index) => index % 3 === 0 ? index : `echo ${index}`);
  const event: OpenCodeRecordedEvent = { event: { type: 'permission.asked', data: { id, sessionID, action: 'shell', resources, save: ['echo *'] } } };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([event, settled(id)])] }, { options: {
    displayPolicy: (value, { field }) => field !== 'permission.resource' ? value : Number(value.slice(5)) % 3 === 1 ? undefined : `[${value}]`,
  } });
  try {
    const execution = (await harness.createSession()).startTurn(openCodeTurn('Review'));
    let previous: AgentProviderOutput | undefined;
    for await (const output of execution.outputs) {
      if (output.kind === 'event' && output.event.type === 'request.opened') {
        const { request } = output.event.payload;
        assert.ok(request.requestKind === 'approval' && previous?.kind === 'event' && previous.event.type === 'runtime.warning');
        assert.deepEqual(request.options.map(({ optionId }) => optionId), ['once', 'always', 'reject']);
        assert.match(request.prompt, /to use shell: \[echo 2\], \[echo 5\], \[echo 8\]/u);
        const { message } = previous.event.payload;
        assert.ok(message.length <= 4_000);
        const evidence = previous.evidence?.data;
        assert.ok(evidence && typeof evidence === 'object' && 'unreadable' in evidence && 'omitted' in evidence);
        const { altered, hidden, unreadable, omitted } = evidence;
        assert.ok(Array.isArray(altered) && Array.isArray(hidden) && Array.isArray(unreadable));
        assert.deepEqual(altered, Array.from({ length: 100 }, (_, index) => `resources[${index * 3 + 2}]`));
        assert.deepEqual(hidden, Array.from({ length: 100 }, (_, index) => `resources[${index * 3 + 1}]`));
        assert.ok(unreadable.length > 0 && unreadable.length < 100);
        assert.deepEqual(unreadable, Array.from({ length: unreadable.length }, (_, index) => `resources[${index * 3}]`));
        assert.equal(omitted, 900 - altered.length - hidden.length - unreadable.length);
        assert.match(message, new RegExp(` and ${omitted} more$`, 'u'));
        assert.deepEqual(replies(harness), []);
        assert.equal((await execution.resolveRequest({ resolution: select(request, 'always') })).status, 'delivered');
      }
      previous = output;
    }
    assert.deepEqual(replies(harness), [[id, 'always']]);
    finish(previous);
  } finally {
    await harness.dispose();
  }
});
