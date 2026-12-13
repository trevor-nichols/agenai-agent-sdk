// ------------------------------------------------------------------------------------------------
//                carriedToolKind.test.ts - A carried tool call keeps the kind it was first published with
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { openCodeRecordingPath, type OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const CHILD = 'ses_carried_kind00001';
const CALL = 'call_carried_kind';
const call = { sessionID: CHILD, assistantMessageID: 'msg_carried_kind', id: CALL };
const event = (type: string, data: Readonly<Record<string, unknown>>): OpenCodeRecordedEvent => ({ event: { type, data } });

function withMcpServers(names: readonly string[]): Readonly<Record<string, unknown>> {
  const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
  catalogs.mcp.data = names.map((name) => ({ name, status: { status: 'connected' } }));
  return catalogs;
}

const opened = [
  event('session.created', { sessionID: CHILD, parentID: OPENCODE_TEST_SESSION, title: 'Review lookup' }),
  event('session.execution.started', { sessionID: CHILD }),
  event('session.tool.input.started', { ...call, name: 'review_lookup' }),
];
const finished = [
  event('session.tool.input.ended', { ...call }),
  event('session.tool.called', { ...call, input: { query: 'open reviews' }, executed: true }),
  event('session.tool.success', { ...call, content: [{ type: 'text', text: 'Two reviews are open.' }], executed: true, metadata: {} }),
  event('session.execution.succeeded', { sessionID: CHILD }),
];

function calls(events: readonly AgentEvent[]) {
  return events.flatMap((entry) => ((entry.type === 'item.started' || entry.type === 'item.completed') && entry.payload.itemKind !== 'assistant_message'
    && entry.payload.itemKind !== 'collaboration_tool_call'
    ? [{ type: entry.type, kind: entry.payload.itemKind, status: entry.payload.status, reference: entry.providerRefs?.itemId,
      details: 'details' in entry.payload ? entry.payload.details : undefined }] : []));
}

for (const row of [
  { name: 'an MCP server connects', before: [], after: ['review'], kind: 'dynamic_tool_call', details: { toolName: 'review_lookup' } },
  { name: 'its MCP server disconnects', before: ['review'], after: [], kind: 'mcp_tool_call', details: { serverName: 'review', toolName: 'lookup' } },
] as const) {
  test(`a carried tool call ends with the kind it was first published with when ${row.name} between turns`, { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ catalogs: withMcpServers(row.before), events: [[
      ...openCodeSyntheticTurn(opened, 'msg_first_carried_kind'), { mcpServers: row.after },
      ...openCodeSyntheticTurn(finished, 'msg_next_carried_kind'),
    ]] });
    try {
      const session = await harness.createSession();
      const turn = (prompt: string, id: string) => runOpenCodeTurn(session, openCodeTurn(prompt, id)).then((events) => ({ events, failure: undefined }),
        (error: unknown) => ({ events: [] as readonly AgentEvent[], failure: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }));
      const [one, two] = [await turn('Start the child', '1'), await turn('Finish the child', '2')];
      assert.deepEqual([one.failure, two.failure], [undefined, undefined]);
      const [first, second] = [one.events, two.events];
      const reference = CALL;
      assert.deepEqual(calls(first).map(({ kind }) => kind), [row.kind, row.kind]);
      assert.deepEqual(calls(second).map(({ type, kind, status, reference }) => ({ type, kind, status, reference })), [
        { type: 'item.started', kind: row.kind, status: 'in_progress', reference },
        { type: 'item.completed', kind: row.kind, status: 'completed', reference },
      ]);
      assert.deepEqual(calls(second).at(-1)?.details, row.kind === 'dynamic_tool_call'
        ? { ...row.details, actionSummary: 'open reviews', success: true } : row.details);
      assert.deepEqual(ofType(second, 'turn.completed').map(({ payload }) => payload.outcome), ['completed']);
    } finally {
      await harness.dispose();
    }
  });
}
