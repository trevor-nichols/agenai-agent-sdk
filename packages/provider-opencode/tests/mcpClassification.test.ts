// ------------------------------------------------------------------------------------------------
//                mcpClassification.test.ts - OpenCode's connected MCP servers decide which tools are MCP tools
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { openCodeRecordingPath, type OpenCodeRecordedEvent } from '../src/testing/index.js';
import {
  createOpenCodeHarness,
  ofType,
  openCodeSyntheticTurn,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
} from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const assistantMessageID = 'msg_mcp_tools';

/** The recorded catalogs with these MCP servers connected in place of the recorded one. */
function withMcpServers(names: readonly string[]): Readonly<Record<string, unknown>> {
  const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
  catalogs.mcp.data = names.map((name) => ({ name, status: { status: 'connected' } }));
  return catalogs;
}

/** One successful OpenCode tool call, as OpenCode reports its lifetime. */
function toolCall(id: string, name: string, input: Readonly<Record<string, unknown>>): readonly OpenCodeRecordedEvent[] {
  const call = { sessionID, id, assistantMessageID };
  return [
    { event: { type: 'session.tool.input.started', data: { ...call, name } } },
    { event: { type: 'session.tool.called', data: { ...call, input } } },
    { event: { type: 'session.tool.success', data: { ...call, content: [], metadata: {} } } },
  ];
}

async function completedTools(mcpServers: readonly string[], calls: readonly OpenCodeRecordedEvent[]) {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(calls)], catalogs: withMcpServers(mcpServers) });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Use the tools'));
    return ofType(events, 'item.completed').map((event) => event.payload).filter((item) => item.itemKind !== 'assistant_message')
      .map((item) => [item.itemKind, item.status, 'details' in item ? item.details : undefined]);
  } finally {
    await harness.dispose();
  }
}

test('a tool whose name starts with two MCP server names belongs to the longest: github_enterprise_search is github_enterprise\'s search', { timeout: 30_000 }, async () => {
  assert.deepEqual(await completedTools(['github', 'github_enterprise'], [
    ...toolCall('call_enterprise', 'github_enterprise_search', { query: 'flaky test' }),
    ...toolCall('call_github', 'github_search', { query: 'flaky test' }),
  ]), [
    ['mcp_tool_call', 'completed', { serverName: 'github_enterprise', toolName: 'search' }],
    ['mcp_tool_call', 'completed', { serverName: 'github', toolName: 'search' }],
  ]);
});

test('an MCP tool named like a native tool stays an MCP tool call', { timeout: 30_000 }, async () => {
  assert.deepEqual(await completedTools(['local'], [
    ...toolCall('call_local_shell', 'local_shell', { command: 'ls' }),
    ...toolCall('call_native_shell', 'shell', { command: 'ls' }),
  ]), [
    ['mcp_tool_call', 'completed', { serverName: 'local', toolName: 'shell' }],
    ['command_execution', 'completed', { commandSummary: 'ls' }],
  ]);
});
