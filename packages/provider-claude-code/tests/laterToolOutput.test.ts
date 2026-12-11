// ------------------------------------------------------------------------------------------------
//                laterToolOutput.test.ts - A tool's result Claude delivers after its first is published (checklist 4)
// ------------------------------------------------------------------------------------------------
// Review 6 A's shapes on 2.1.332's documented behaviour: a detached WebSearch or WebFetch call's real result arrives in a later
// turn, and a backgrounded MCP task's resource links arrive in its task_notification. Each is published under the originating call.

import assert from 'node:assert/strict';
import test from 'node:test';
import { openRealPeer, PEER_SESSION, peerUuid } from './support/realPeer.js';
import { launched, result, run } from './support/planPeer.js';

const tool = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant', session_id: PEER_SESSION, parent_tool_use_id: null, uuid: peerUuid(40500),
  message: { id: 'msg_detached_result', type: 'message', role: 'assistant', model: 'claude-test',
    content: [{ type: 'tool_use', id, name, input }] },
});
const toolResult = (id: string, sequence: number, text: string, structured: unknown) => ({
  type: 'user', session_id: PEER_SESSION, parent_tool_use_id: null, uuid: peerUuid(sequence), timestamp: '2026-11-26T17:00:00Z',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: false, content: [{ type: 'text', text }] }] },
  tool_use_result: structured,
});
const serialized = (events: unknown) => JSON.stringify(events);

test('2.1.332 detached WebSearch publishes the later tool result', async (t) => {
  const id = 'toolu_detached_web';
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitUser: 'prompt-1' },
    { write: tool(id, 'WebSearch', { query: 'test' }) },
    { write: toolResult(id, 40501, 'tool continues in the background', { detachedToolCall: true }) },
    { write: result('prompt-1', 1) }, { awaitUser: 'prompt-2' },
    { write: toolResult(id, 40502, 'the web result arrived in turn two', { result: 'the web result arrived in turn two' }) },
    { write: result('prompt-2', 2) },
  ] }, {}, true);
  const session = await peer.session();
  const first = await run(session, 'turn-detached', 'default');
  const second = await run(session, 'turn-detached-result', 'default');
  assert.match(serialized(first), /tool continues in the background/);
  assert.match(serialized(second), /the web result arrived in turn two/);
});

test('2.1.332 publishes the final resource link of a background MCP tool', async (t) => {
  const id = 'toolu_detached_mcp';
  const key = 'test-value-0000-XyZ';
  const links = [{ name: 'review-result.txt', uri: 'artifact://review/mcp-result' }];
  const expected = ['review-result.txt: artifact://review/mcp-result'];
  for (let start = 0; start < key.length; start += 1) {
    for (let end = start + 1; end <= key.length; end += 1) {
      const piece = key.slice(start, end);
      const settled = piece.length * 2 >= key.length ? '[REDACTED]' : piece;
      links.push({ name: piece, uri: piece });
      expected.push(settled + ': ' + settled);
    }
  }
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitUser: 'prompt-1' }, { write: tool(id, 'mcp__spike-echo__echo', { text: 'test' }) },
    { write: toolResult(id, 40503, 'the MCP task has started in the background', { backgroundTaskId: 'task-review-mcp' }) },
    { write: {
      type: 'system', subtype: 'task_notification', task_id: 'task-review-mcp', tool_use_id: id, status: 'completed',
      output_file: '/tmp/scripted-tool-output', summary: 'the MCP task finished',
      resource_links: links,
      session_id: PEER_SESSION, uuid: peerUuid(40504),
    } },
    { write: result('prompt-1', 1) },
  ] }, { extraSecretValues: [key] }, true);
  const events = await run(await peer.session(), 'turn-mcp-task', 'default');
  assert.match(serialized(events), /the MCP task has started in the background/);
  const output = events.filter((event) => event.type === 'content.delta').map((event) => event.payload.delta).join('');
  assert.ok(output.endsWith(expected.join('\n')));
});
