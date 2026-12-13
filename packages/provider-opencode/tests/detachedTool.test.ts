// ------------------------------------------------------------------------------------------------
//                detachedTool.test.ts - OpenCode's child tools keep their call evidence across parent turns
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const CHILD = 'ses_detached_tool00001';
const SHELL = 'sh_detached_tool';
const CALL = 'call_detached_tool';
const call = { sessionID: CHILD, assistantMessageID: 'msg_detached_tool', id: CALL };
const event = (type: string, data: Readonly<Record<string, unknown>>, created?: number): OpenCodeRecordedEvent =>
  ({ event: { type, data, ...(created === undefined ? {} : { created }) } });

const start = [
  event('session.created', { sessionID: CHILD, parentID: OPENCODE_TEST_SESSION, title: 'Background tool' }),
  event('session.execution.started', { sessionID: CHILD }),
  event('session.tool.input.started', { ...call, name: 'shell' }),
  event('session.tool.called', { ...call, input: { command: 'printf result' }, executed: true }),
  event('shell.created', { info: { id: SHELL, status: 'running', command: 'printf result', cwd: '/srv/agenai/workspace/tools',
    shell: '/bin/sh', file: '/tmp/detached.out', metadata: { sessionID: CHILD }, time: { started: 100 } } }, 100),
  event('session.tool.success', { ...call, content: [{ type: 'text', text: 'Child command continues.\n' }], executed: true,
    metadata: { status: 'running', shellID: SHELL } }),
];

function commands(events: readonly AgentEvent[], type: 'item.started' | 'item.completed') {
  return ofType(events, type).filter(({ payload }) => payload.itemKind === 'command_execution')
    .map(({ providerRefs, payload }) => ({
      owner: providerRefs?.conversationId, reference: providerRefs?.itemId, status: payload.status, id: payload.itemId,
      details: payload.itemKind === 'command_execution' ? payload.details : undefined,
    }));
}

const details = { commandSummary: 'printf result', workingPath: 'tools' };
const cases = [
  { name: 'native shell exit', events: [event('shell.exited', { id: SHELL, exit: 2, status: 'exited' }, 187),
    event('tui.toast.show', { title: 'Checkpoint', message: 'Shell exited', variant: 'warning' }),
    event('session.execution.succeeded', { sessionID: CHILD })], checkpoint: 'Checkpoint: Shell exited',
    status: 'failed', details: { ...details, exitCode: 2, durationMs: 87 } },
  { name: 'native tool abortion', events: [event('session.tool.failed', { ...call, error: { type: 'aborted', message: 'Tool execution interrupted' },
    executed: true })], status: 'canceled', details, secondText: ['Tool execution interrupted'] },
  { name: 'child execution interruption', events: [event('session.execution.interrupted', { sessionID: CHILD, reason: 'user' })],
    status: 'failed', details },
] as const;

for (const row of cases) {
  test(`a detached command continues with its own evidence after ${row.name}`, async () => {
    const harness = await createOpenCodeHarness({ events: [[...openCodeSyntheticTurn(start, 'msg_first_detached_tool'),
      ...openCodeSyntheticTurn(row.events, 'msg_next_detached_tool')]] });
    try {
      const session = await harness.createSession();
      const first = await runOpenCodeTurn(session, openCodeTurn('Start the child', '1'));
      const second = await runOpenCodeTurn(session, openCodeTurn('Observe the child', '2'));
      const opened = commands(first, 'item.started');
      const continued = commands(second, 'item.started');
      assert.deepEqual(commands(first, 'item.completed'), [{ owner: CHILD, reference: CALL, id: opened[0]?.id, status: 'completed', details }]);
      assert.deepEqual(continued, [{ owner: CHILD, reference: CALL, id: continued[0]?.id, status: 'in_progress', details }]);
      assert.notEqual(continued[0]?.id, opened[0]?.id);
      assert.deepEqual(commands(second, 'item.completed'), [
        { owner: CHILD, reference: CALL, id: continued[0]?.id, status: row.status, details: row.details },
      ]);
      assert.deepEqual([first, second].map((items) => ofType(items, 'content.delta').filter(({ payload }) => payload.streamKind === 'command_output')
        .map(({ payload }) => payload.delta).join('')), ['Child command continues.\n', 'secondText' in row ? row.secondText.join('') : '']);
      if ('checkpoint' in row) {
        const timeline = second.flatMap((entry) => {
          if (entry.type === 'runtime.warning' && entry.payload.message === row.checkpoint) return [entry.payload.message];
          return entry.type === 'item.completed' && entry.providerRefs?.itemId === CALL ? [entry.payload.status] : [];
        });
        assert.deepEqual(timeline, ['failed', row.checkpoint]);
      }
      assert.deepEqual([first.at(-1)?.type, second.at(-1)?.type], ['turn.completed', 'turn.completed']);
    } finally {
      await harness.dispose();
    }
  });
}


test('a cut closes a carried command even if the next turn never saw a child update', async () => {
  const next = openCodeSyntheticTurn([], 'msg_next_detached_tool').slice(0, -1);
  const harness = await createOpenCodeHarness({ events: [[...openCodeSyntheticTurn(start, 'msg_first_detached_tool'), ...next, { dropStream: true }]] });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Start the child', '1'));
    const observed: AgentEvent[] = [];
    const execution = session.startTurn(openCodeTurn('Observe the child', '2'));
    await assert.rejects(async () => {
      for await (const output of execution.outputs) if (output.kind === 'event') observed.push(output.event);
    });
    const ended = commands(observed, 'item.completed');
    assert.deepEqual(ended, [
      { owner: CHILD, reference: CALL, id: commands(observed, 'item.started')[0]?.id, status: 'failed', details },
    ]);
  } finally {
    await harness.dispose();
  }
});
