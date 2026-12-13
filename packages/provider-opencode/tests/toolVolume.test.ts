// ------------------------------------------------------------------------------------------------
//                toolVolume.test.ts - Every OpenCode tool call reaches the application in a large turn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

test('all 1,025 simultaneous shell calls in one turn reach the application with their linked exits', async () => {
  const ids = Array.from({ length: 1_025 }, (_, index) => `call_volume_${index}`);
  const calls = ids.flatMap((id, index): OpenCodeRecordedEvent[] => {
    const call = { id, sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_tool_volume' };
    const shellID = `sh_volume_${index}`;
    return [
      { event: { type: 'session.tool.input.started', data: { ...call, name: 'shell' } } },
      { event: { type: 'session.tool.called', data: { ...call, input: { command: 'printf volume' }, executed: true } } },
      { event: { type: 'shell.created', data: { info: { id: shellID, status: 'running', command: 'printf volume',
        cwd: '/srv/agenai/workspace', shell: '/bin/sh', file: '/tmp/volume.out', metadata: { sessionID: OPENCODE_TEST_SESSION }, time: { started: 1000 } } } } },
      { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: 'Running' }],
        metadata: { status: 'running', shellID }, executed: true } } },
    ];
  });
  const exits: OpenCodeRecordedEvent[] = ids.map((_, index) => ({ event: { type: 'shell.exited',
    data: { id: `sh_volume_${index}`, status: 'exited', exit: index === ids.length - 1 ? 2 : 0 } } }));
  const body = [...calls, ...exits];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(body)] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Read the files'));
    assert.deepEqual(ofType(events, 'item.started').map((event) => event.providerRefs?.itemId), ids);
    assert.deepEqual(ofType(events, 'item.completed').map((event) => [event.providerRefs?.itemId, event.payload.status,
      event.payload.itemKind === 'command_execution' ? event.payload.details?.exitCode : undefined]),
      ids.map((id, index) => index === ids.length - 1 ? [id, 'failed', 2] : [id, 'completed', 0]));
  } finally {
    await harness.dispose();
  }
});
