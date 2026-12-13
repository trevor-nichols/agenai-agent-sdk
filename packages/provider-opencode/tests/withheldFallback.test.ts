// ------------------------------------------------------------------------------------------------
//                withheldFallback.test.ts - A carried item completes whatever the display policy refuses
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const CHILD = 'ses_withheld_close0001';
const SHELL = 'sh_withheld_close';
const CALL = 'call_withheld_close';
const call = { sessionID: CHILD, assistantMessageID: 'msg_withheld_close', id: CALL };
const event = (type: string, data: Readonly<Record<string, unknown>>, created?: number): OpenCodeRecordedEvent =>
  ({ event: { type, data, ...(created === undefined ? {} : { created }) } });

const start = [
  event('session.created', { sessionID: CHILD, parentID: OPENCODE_TEST_SESSION, title: 'Background tool' }),
  event('session.execution.started', { sessionID: CHILD }),
  event('session.tool.input.started', { ...call, name: 'shell' }),
  event('session.tool.called', { ...call, input: { command: 'printf result' }, executed: true }),
  event('shell.created', { info: { id: SHELL, status: 'running', command: 'printf result', cwd: '/srv/agenai/workspace/tools',
    shell: '/bin/sh', file: '/tmp/withheld.out', metadata: { sessionID: CHILD }, time: { started: 100 } } }, 100),
  event('session.tool.success', { ...call, content: [{ type: 'text', text: 'Child command continues.\n' }], executed: true,
    metadata: { status: 'running', shellID: SHELL } }),
];

/** The second turn, in which the call continues, with a policy that fails on every value `refuses` names once it does; what it failed on. */
async function closeRefused(refuses: (value: string) => boolean, title: string) {
  // OpenCode's own call ID: the call continues in this turn's item under it.
  const continuation = CALL;
  let refusing = false;
  const refused: string[] = [];
  const policy: ProviderDisplayPolicy = (value) => {
    if (!refusing || !refuses(value)) return value;
    refused.push(value);
    throw new Error('display policy failed');
  };
  const harness = await createOpenCodeHarness({ events: [[...openCodeSyntheticTurn(start, 'msg_first_withheld_close'),
    ...openCodeSyntheticTurn([event('session.tool.progress', { ...call, metadata: { status: 'running', shellID: SHELL } }),
      { pauseMs: 300 } as never], 'msg_next_withheld_close')]] },
  { options: { displayPolicy: policy } });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Start the child', '1'));
    const events: AgentEvent[] = [];
    for await (const output of session.startTurn(openCodeTurn('Let the parent finish', '2')).outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type === 'item.started' && output.event.providerRefs?.itemId === continuation) refusing = true;
    }
    const started = events.find((entry) => entry.type === 'item.started' && entry.providerRefs?.itemId === continuation);
    assert.ok(started?.type === 'item.started');
    const ended = events.filter((entry) => entry.type === 'item.completed' && entry.payload.itemId === started.payload.itemId);
    // The call's details were published in the first turn; it ends with them and OpenCode's references, as a call does.
    assert.deepEqual(ended.map((entry) => entry.type === 'item.completed' ? { providerRefs: entry.providerRefs, payload: entry.payload } : undefined), [{
      providerRefs: { conversationId: CHILD, itemId: continuation, turnId: '2' },
      payload: { itemId: started.payload.itemId, itemKind: 'command_execution', status: 'completed', title,
        details: { commandSummary: 'printf result', workingPath: 'tools' } },
    }]);
    assert.deepEqual(events.filter((entry) => entry.type === 'runtime.warning' && entry.payload.code === 'opencode_item_details_withheld'), []);
    const last = events.at(-1);
    assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : last?.type, 'completed');
    return refused;
  } finally {
    await harness.dispose();
  }
}

test('a carried command completes with its details and OpenCode\'s references: a policy that would refuse the reference is never asked about it',
  { timeout: 30_000 }, async () => {
    assert.deepEqual(await closeRefused((value) => value.includes(CALL), 'Shell command'), []);
  });

test('a display policy that fails on everything once the call continues refuses that text only: the call and the turn complete, the title '
  + 'the policy fails on fixed', { timeout: 30_000 }, async () => {
  assert.ok((await closeRefused(() => true, '[REDACTED]')).includes('Shell command'));
});
