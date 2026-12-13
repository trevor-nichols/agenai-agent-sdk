// ------------------------------------------------------------------------------------------------
//                toolEvidence.test.ts - A tool item's name and success only as OpenCode reported them, through the driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

type Json = Readonly<Record<string, unknown>>;
const call = (id: string) => ({ sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_tool_evidence', id });

function started(id: string, input: Json, name?: string): readonly OpenCodeRecordedEvent[] {
  return [
    { event: { type: 'session.tool.input.started', data: { ...call(id), ...(name === undefined ? {} : { name }) } } },
    { event: { type: 'session.tool.called', data: { ...call(id), input, executed: false } } },
  ];
}

test('a tool the turn closes without OpenCode\'s own end reports no success, and one OpenCode named nothing is given no name', async () => {
  const longName = `plugin_${'x'.repeat(300)}`;
  const body = [
    ...started('call_glob_done', { pattern: '**/*.md' }, 'glob'),
    { event: { type: 'session.tool.success', data: { ...call('call_glob_done'), content: [{ type: 'text', text: 'notes.md' }], executed: false } } },
    ...started('call_grep_failed', { pattern: 'TODO' }, 'grep'),
    { event: { type: 'session.tool.failed', data: { ...call('call_grep_failed'), error: { type: 'tool.failure', message: 'Bad pattern' }, executed: false } } },
    ...started('call_read_open', { path: 'notes.md' }, 'read'),
    ...started('call_unnamed_open', { query: 'release notes' }),
    ...started('call_long_name_open', {}, longName),
    // A plugin tool may bear any name, one an ordinary object inherits included.
    ...started('call_constructor_open', { path: 'notes.md' }, 'constructor'),
  ];
  // OpenCode's execution fails with three calls it never reported ended.
  const events = [...openCodeSyntheticTurn(body).slice(0, -1),
    { event: { type: 'session.execution.failed', data: { sessionID: OPENCODE_TEST_SESSION, error: { type: 'provider.unavailable', message: 'Unavailable' } } } }];
  const harness = await createOpenCodeHarness({ events: [events] });
  try {
    const turn = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Look around'));
    assert.deepEqual(ofType(turn, 'turn.completed').map((event) => event.payload.outcome), ['failed']);
    assert.deepEqual(ofType(turn, 'item.completed').map(({ payload: { itemId: _itemId, ...item } }) => item), [
      { status: 'completed', title: 'Glob', itemKind: 'dynamic_tool_call', details: { toolName: 'glob', actionSummary: '**/*.md', success: true } },
      { status: 'failed', title: 'Grep', itemKind: 'dynamic_tool_call', details: { toolName: 'grep', actionSummary: 'TODO', success: false } },
      { status: 'failed', title: 'Read', itemKind: 'dynamic_tool_call', details: { toolName: 'read', actionSummary: 'notes.md' } },
      { status: 'failed', title: 'OpenCode tool', itemKind: 'dynamic_tool_call', details: { actionSummary: 'release notes' } },
      { status: 'failed', title: longName.slice(0, 200), itemKind: 'dynamic_tool_call', details: { toolName: longName.slice(0, 160) } },
      { status: 'failed', title: 'constructor', itemKind: 'dynamic_tool_call', details: { toolName: 'constructor', actionSummary: 'notes.md' } },
    ]);
  } finally {
    await harness.dispose();
  }
});
