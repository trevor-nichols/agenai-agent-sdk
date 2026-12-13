// ------------------------------------------------------------------------------------------------
//                compactionBackpressure.test.ts - Manual compaction settles its item before the operation returns
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { readOpenCodeRecording } from '../src/testing/index.js';
import {
  accepted, assertLifecycle, CHILD, childTraffic, compactionEnd, completed, executionSuccess, failed, invoke, lifecycle, ROOT, start,
} from './support/compactionHarness.js';
import { ofType, openCodeSyntheticTurn, openCodeTurn, runOpenCodeTurn } from './support/harness.js';
import { createIngressHarness } from './support/ingressHarness.js';

test('the installed OpenCode 2.2.5 compaction recording settles successfully with eight ingress slots', async () => {
  assert.equal(readOpenCodeRecording('compaction').filter((entry) => entry.event.type === 'session.compaction.delta').length, 249);
  const harness = await createIngressHarness({ events: ['compaction'] }, { limits: { maximumItems: 8 } });
  try {
    const outputs: AgentProviderOutput[] = [];
    const summary = readOpenCodeRecording('compaction').find(({ event }) => event.type === 'session.compaction.ended')?.event.data.text;
    assert.deepEqual(await invoke(await harness.createSession(), (output) => { outputs.push(output); }), { ...completed, outputText: summary });
    assertLifecycle(lifecycle(outputs), 'completed');
  } finally {
    await harness.dispose();
  }
});

for (const scenario of ['end behind backlog', 'still active after backlog', 'execution success behind backlog'] as const) {
  test(`compaction with ${scenario} settles before returning accepted`, async () => {
    const values = Array.from('abcdefghijkl');
    const head = scenario === 'execution success behind backlog' ? [...start, compactionEnd] : start;
    const tail = scenario === 'end behind backlog' ? [compactionEnd, executionSuccess]
      : scenario === 'execution success behind backlog' ? [executionSuccess] : [];
    const harness = await createIngressHarness({ events: [[...head, ...childTraffic(values), ...tail,
      ...openCodeSyntheticTurn([], 'msg_after_compaction_pressure')]] }, { limits: { maximumItems: 8 } });
    try {
      const session = await harness.createSession();
      const outputs: AgentProviderOutput[] = [];
      assert.deepEqual(await invoke(session, (output) => { outputs.push(output); }), accepted);
      assertLifecycle(lifecycle(outputs), 'failed');
      assert.deepEqual(harness.server.requests().filter((request) => request.path === '/api/session/active'), []);
      if (scenario === 'still active after backlog') {
        await session.close({ reason: 'shutdown' });
        assertLifecycle(lifecycle(outputs), 'failed');
        assert.deepEqual(harness.server.requests().filter((request) => request.path === `/api/session/${ROOT}/interrupt`)
          .map((request) => request.method), ['POST']);
      } else {
        const next = await runOpenCodeTurn(session, openCodeTurn('Continue after compaction'));
        assert.deepEqual(ofType(next, 'content.delta').map((event) => [event.providerRefs?.conversationId, event.payload.delta]),
          values.map((value) => [CHILD, value]));
        assert.deepEqual(ofType(next, 'turn.completed').map((event) => event.payload.outcome), ['completed']);
        assert.deepEqual(ofType(next, 'item.completed').map((event) => [event.payload.itemKind, event.payload.status]),
          [['assistant_message', 'completed']]);
      }
    } finally {
      await harness.dispose();
    }
  });
}

test('execution success without a native compaction end fails the operation and its item', async () => {
  const harness = await createIngressHarness({ events: [[...start, executionSuccess]] }, { limits: { maximumItems: 8 } });
  try {
    const outputs: AgentProviderOutput[] = [];
    assert.deepEqual(await invoke(await harness.createSession(), (output) => { outputs.push(output); }), failed);
    assertLifecycle(lifecycle(outputs), 'failed');
  } finally {
    await harness.dispose();
  }
});
