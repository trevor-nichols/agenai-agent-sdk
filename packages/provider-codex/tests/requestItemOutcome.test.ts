// ------------------------------------------------------------------------------------------------
//                requestItemOutcome.test.ts - An item that is only a request ends as the member answered it - Dependencies: requestShapeSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentApprovalOptionId, type AgentEvent } from '@agen-ai/agent-protocol';

import { requestShapeSession, type NativeRequest } from './support/requestShapeSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const CANCELED = 'the member canceled the request';

/** Codex's request shapes whose prompt is the item's whole lifecycle. */
const REQUESTS: readonly NativeRequest[] = [
  { id: 'checkpoint', method: 'item/commandExecution/requestApproval', params: {
    itemId: 'call-deploy', startedAtMs: 1, command: 'pnpm deploy', cwd: '/workspace', kind: 'humanCommand',
    approvalId: 'approval-checkpoint', availableDecisions: ['accept', 'decline', 'cancel'] } },
  { id: 'permissions', method: 'item/permissions/requestApproval', params: {
    itemId: 'permissions-1', startedAtMs: 1, cwd: '/workspace', permissions: { network: { enabled: true } } } },
  { id: 'tool-approval', method: 'mcpServer/elicitation/request', params: {
    serverName: 'tickets', mode: 'form', message: 'Allow the tickets MCP server to run tool "create_ticket"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'create_ticket', persist: ['session', 'always'] } } },
];

/** What each answer does in Codex: it runs or grants what was asked, or it does not. */
const REFERENCE: Readonly<Record<string, 'completed' | 'canceled'>> = {
  accept: 'completed', session: 'completed', always: 'completed', turn: 'completed', strictAutoReview: 'completed',
  decline: 'canceled', cancel: 'canceled', [CANCELED]: 'canceled',
};

function subjectEnd(events: readonly AgentEvent[], itemId: string): string | undefined {
  const ends = events.flatMap((event) => event.type === 'item.completed' && event.payload.itemId === itemId ? [event.payload.status] : []);
  assert.ok(ends.length <= 1);
  return ends[0];
}

// ------------------------------------------------------------------------------------------------
//                Outcomes
// ------------------------------------------------------------------------------------------------

test('every answer to every request that is its own item ends that item as the answer does, whether or not Codex resolves it', async (t) => {
  const session = await requestShapeSession(t);
  const mismatches: string[] = [];
  for (const request of REQUESTS) {
    for (const resolves of [true, false]) {
      const offered = await session.open([request]);
      const first = offered.requests[0];
      assert.ok(first?.requestKind === 'approval');
      const choices = [...first.options.map(({ optionId }) => optionId), CANCELED];
      await session.settle(offered, [request.id]);
      for (const choice of choices) {
        const turn = await session.open([request]);
        const asked = turn.requests[0];
        assert.ok(asked?.requestKind === 'approval' && asked.subject.kind !== 'plan');
        await session.answer(turn, choice === CANCELED
          ? { requestKind: 'approval', requestId: asked.requestId, disposition: 'canceled' }
          : { requestKind: 'approval', requestId: asked.requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId(choice) });
        const end = subjectEnd(await session.settle(turn, resolves ? [request.id] : []), asked.subject.itemId);
        if (REFERENCE[choice] === undefined || end !== REFERENCE[choice]) {
          mismatches.push(`${request.method} ${choice} ${resolves ? 'resolved' : 'unresolved'}: ${end}`);
        }
      }
    }
  }
  assert.deepEqual(mismatches, []);
});
