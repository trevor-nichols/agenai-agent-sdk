// ------------------------------------------------------------------------------------------------
//                turnBoundaries.test.ts - A plan end restores only what the provider changed; a stop or close before the prompt sends nothing (item 7, review 25 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { collectOpenCodeTurn, openCodeSelectedConfiguration, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.js';
import { direct, fetchGate, LIMITS, outcome, RECORDED, selection, SERVERS, SESSION_PATH, writes } from './support/lifecycleScene.js';

const agents = (entries: readonly Readonly<Record<string, any>>[]) => entries.map((entry) => (String(entry.path).endsWith('/prompt') ? 'prompt' : entry.body.agent));
const interrupt = (session: AgentProviderSession, turnId: string) => {
  assert.ok(session.interruption.kind === 'supported');
  return session.interruption.interruptTurn({ turnId: parseAgentTurnId(turnId), reason: 'user_requested' });
};

for (const [kind, create] of SERVERS) {
  test(`a plan turn that did not switch the agent leaves another client's native choice in place, on a ${kind} server`, { timeout: 15_000 }, async () => {
    let other: 'armed' | undefined;
    const harness = await create(RECORDED as never, { options: { limits: LIMITS, async fetch(url, init) {
      const endpoint = new URL(String(url));
      if (other === 'armed' && endpoint.pathname === SESSION_PATH && init?.method === 'GET') {
        other = undefined;
        endpoint.pathname += '/agent';
        const switched = await globalThis.fetch(endpoint, { method: 'POST', headers: { ...init.headers as Record<string, string>,
          'content-type': 'application/json' }, body: JSON.stringify({ agent: 'plan' }) });
        assert.equal(switched.status, 204);
      }
      return globalThis.fetch(url, init);
    } } });
    try {
      const session = await harness.resumeSession();
      assert.deepEqual(await selection(session, 'agent', 'build'), { status: 'completed' });
      assert.deepEqual(writes(harness, /\/agent$/u), [], 'OpenCode already held the accepted selection');
      other = 'armed';
      assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Plan only', 'plan-only', 'plan'))), 'completed');
      assert.deepEqual(agents(writes(harness, /\/(agent|prompt)$/u)), ['plan', 'prompt'], 'only the other client wrote an agent');
    } finally {
      await harness.dispose();
    }
  });

  test(`a stop asked from the turn's pre-send callback, on a ${kind} server, sends neither a prompt nor an interrupt`, { timeout: 15_000 }, async () => {
    const harness = await direct(kind, { ...RECORDED, notInterrupted: 1 } as never, { limits: LIMITS });
    try {
      const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: 'triage' }]));
      let stopped: ReturnType<typeof interrupt> | undefined;
      const turn = await collectOpenCodeTurn(session, { ...openCodeTurn('Stop before this prompt', 'stop-before-prompt', 'plan'),
        onProviderExecutionStarted() { stopped = interrupt(session, 'stop-before-prompt'); } });
      assert.ok(stopped, 'the provider called the pre-send callback');
      assert.equal((await stopped).status, 'completed');
      assert.deepEqual({ outcome: outcome(turn), wire: writes(harness, /\/(interrupt|prompt)$/u).length }, { outcome: 'canceled', wire: 0 });
      assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Continue', 'next-turn'))), 'completed');
      assert.deepEqual(agents(writes(harness, /\/agent$/u)), ['plan', 'build', 'triage']);
    } finally {
      await harness.dispose();
    }
  });

  test(`close asked from the turn's pre-send callback, on a ${kind} server, leaves the unsent prompt canceled, never uncertain`, { timeout: 15_000 }, async () => {
    const harness = await direct(kind, RECORDED as never, { limits: LIMITS });
    try {
      const session = await harness.resumeSession();
      let closing: Promise<unknown> | undefined;
      const turn = await collectOpenCodeTurn(session, { ...openCodeTurn('Close before this prompt', 'close-before-prompt', 'plan'),
        onProviderExecutionStarted() { closing = Promise.resolve(session.close({ reason: 'idle' })).catch((error: Error) => error); } })
        .catch((error: Error) => error);
      assert.ok(closing, 'the provider called the pre-send callback');
      await closing;
      assert.deepEqual({ writes: agents(writes(harness, /\/(agent|prompt)$/u)), outcome: turn instanceof Error ? turn.name : outcome(turn) },
        { writes: ['plan', 'build'], outcome: 'canceled' });
    } finally {
      await harness.dispose();
    }
  });

  // A prompt handed to the transport is never cut short (item 7, review 31 A): the stop reaches it once OpenCode holds its entry.
  test(`a stop while the prompt waits before the socket, on a ${kind} server, interrupts the prompt again once OpenCode holds it`, { timeout: 15_000 }, async () => {
    const gate = fetchGate((pathname, method) => pathname === `${SESSION_PATH}/prompt` && method === 'POST');
    const harness = await create({ ...RECORDED, notInterrupted: 1 } as never, { options: { limits: LIMITS, fetch: gate.fetch } });
    try {
      const session = await harness.resumeSession();
      gate.arm();
      const turn = collectOpenCodeTurn(session, openCodeTurn('Do not submit', 'held-prompt')).catch((error: Error) => error);
      await gate.entered;
      assert.ok(['accepted', 'completed'].includes((await interrupt(session, 'held-prompt')).status));
      gate.release();
      await turn;
      assert.deepEqual(writes(harness, /\/(?:prompt|interrupt)$/u).map(({ path }) => path.split('/').at(-1)), ['interrupt', 'prompt', 'interrupt']);
    } finally {
      gate.release();
      await harness.dispose();
    }
  });

  test(`a plan turn cannot use a pending agent to replace an unreadable one, on a ${kind} server; the next turn carries it`, { timeout: 15_000 }, async () => {
    const sessions = { [OPENCODE_TEST_SESSION]: { ...RECORDED.sessions[OPENCODE_TEST_SESSION], agent: { native: 'unreadable' } } };
    const harness = await create({ ...RECORDED, sessions } as never, { options: { limits: LIMITS } });
    try {
      const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: 'triage' }]));
      const turn = await collectOpenCodeTurn(session, openCodeTurn('Plan', 'unreadable-plan', 'plan'));
      assert.equal(outcome(turn), 'failed');
      assert.equal((turn.events.find((event) => event.type === 'runtime.error')?.payload as { error?: { code?: string } } | undefined)?.error?.code,
        'opencode_plan_agent_unrestorable');
      assert.deepEqual(writes(harness, /\/(agent|prompt)$/u), []);
      assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Use my pending agent', 'now-default'))), 'completed');
      assert.deepEqual(agents(writes(harness, /\/agent$/u)), ['triage']);
    } finally {
      await harness.dispose();
    }
  });
}
