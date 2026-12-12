// ------------------------------------------------------------------------------------------------
//                ownerOperations.test.ts - Work OpenCode may still run is settled before anything goes back; outcomes follow OpenCode's answers (lifecycle census)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { rootEvent } from './support/compactionHarness.js';
import { collectOpenCodeTurn, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { direct, LIMITS, RECORDED, selection, SERVERS, writes } from './support/lifecycleScene.js';
import { request, wireFates } from './support/wireFates.js';

const operate = (session: AgentProviderSession, operationId: string) => Promise.resolve((session as unknown as { operations: {
  invokeOperation(input: unknown): Promise<Readonly<{ status: string; error?: { code: string } }>> } }).operations.invokeOperation({
  invocation: { invocationId: parseAgentOperationInvocationId(`${operationId}-1`), operationId: parseAgentOperationId(operationId), expectedRevision: 1, values: [] },
  observationTurnId: 'observe' as never, onOutput: () => undefined })).catch((error: Error) => ({ status: 'threw', error: { code: error.name } }));

test('close restores a setting only once OpenCode no longer runs the compaction in flight: never while it lists the session executing', { timeout: 20_000 }, async () => {
  const fates = wireFates();
  let activeAtRestore: boolean | undefined;
  // Asked of OpenCode itself as the restore is sent: is the root session still executing?
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).includes('/agent') && JSON.parse(String(init.body)).agent === 'build') {
      const active = await (await globalThis.fetch(new URL('/api/session/active', String(url)), { headers: init.headers })).json();
      activeAtRestore = Object.keys((active as { data?: object }).data ?? {}).includes(OPENCODE_TEST_SESSION);
    }
    return fates.fetch(url, init);
  };
  const compacting = [rootEvent('session.inbox.enqueued', { inboxID: 'msg_compact_running', item: { type: 'compaction' } }), rootEvent('session.execution.started'),
    rootEvent('session.inbox.delivered', { inboxID: 'msg_compact_running' }), rootEvent('session.compaction.started', { reason: 'manual', inputID: 'msg_compact_running' })]
    .map((entry, index) => (index === 0 ? { ...entry, gate: 'compact' } : entry));
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, events: [compacting] } as never, { options: { limits: LIMITS, fetch } });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    fates.on(request('POST', '/compact'), { kind: 'held' });
    const compaction = operate(session, 'compact-session');
    await fates.arrived;
    const closing = session.close({ reason: 'idle' });
    setTimeout(() => fates.release(), 100);
    await Promise.all([closing, compaction]);
    assert.equal(activeAtRestore, false);
  } finally {
    fates.release();
    await harness.dispose();
  }
});

test('a reader that returns early from a running plan turn has it settled first: interrupted, plan mode back, before the next selection writes', { timeout: 20_000 }, async () => {
  const interrupted = { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: OPENCODE_TEST_SESSION } } } as never;
  const harness = await direct('attached', { ...RECORDED, events: [openCodeSyntheticTurn([interrupted], 'msg_plan_returned')] } as never, { limits: LIMITS });
  try {
    const session = await harness.resumeSession();
    const outputs = session.startTurn(openCodeTurn('Plan it', 'plan', 'plan')).outputs[Symbol.asyncIterator]();
    for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
      if (next.value.kind === 'event' && next.value.event.type === 'turn.started') break;
    }
    await outputs.return?.();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    assert.deepEqual(writes(harness, /\/(agent|interrupt)$/u).map((entry) => entry.body?.agent ?? 'interrupt'), ['plan', 'interrupt', 'build', 'triage']);
  } finally {
    await harness.dispose();
  }
});

for (const [kind, create] of SERVERS) {
  test(`a revert OpenCode committed, its verification read failing, on a ${kind} server, is accepted, never reported refused`, { timeout: 15_000 }, async () => {
    const fates = wireFates();
    const sessions = { [OPENCODE_TEST_SESSION]: { ...RECORDED.sessions[OPENCODE_TEST_SESSION], revert: { messageID: 'msg_second' } } };
    const harness = await create({ ...RECORDED, sessions, messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_first', type: 'user' }, { id: 'msg_second', type: 'user' }] } } as never,
      { options: { limits: LIMITS, fetch: fates.fetch } });
    try {
      const session = await harness.resumeSession();
      fates.on(({ method, path }) => method === 'GET' && path.endsWith('/message') && writes(harness, /\/revert\/commit$/u).length > 0, { kind: 'status', status: 404 }, 5);
      const result = await operate(session, 'keep-revert');
      assert.deepEqual({ status: result.status, commits: writes(harness, /\/revert\/commit$/u).length }, { status: 'accepted', commits: 1 });
    } finally {
      await harness.dispose();
    }
  });
}

test('a compaction\'s late stop of the server it used leaves the replacement another port started meanwhile', { timeout: 20_000 }, async () => {
  const exiting = [{ ...rootEvent('session.inbox.enqueued', { inboxID: 'msg_compact_exit', item: { type: 'compaction' } }), gate: 'compact' },
    { event: { id: 'evt_compaction_exit', type: 'session.execution.started', data: { sessionID: OPENCODE_TEST_SESSION } } }];
  const harness = await direct('spawned', { ...RECORDED, events: [exiting, openCodeSyntheticTurn([], 'msg_after_replacement')], exitAfterEvent: 'evt_compaction_exit' } as never, { limits: LIMITS });
  try {
    const session = await harness.resumeSession();
    const replaced = Promise.withResolvers<void>();
    let held = false;
    const compaction = Promise.resolve((session as unknown as { operations: { invokeOperation(input: unknown): Promise<unknown> } }).operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact-exit'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
      observationTurnId: 'observe' as never,
      // The compaction's error path waits here, after its server exited, until the replacement is up.
      onOutput: async () => { if (!held) { held = true; await replaced.promise; } },
    })).catch(() => undefined);
    const launched = () => harness.requests().filter((entry) => entry.kind === 'launch').length;
    for (const started = Date.now(); !held && Date.now() - started < 10_000;) await new Promise((resolve) => setTimeout(resolve, 20));
    await (session.environment as unknown as { readEnvironment(input: unknown): Promise<unknown> }).readEnvironment({ environmentId: 'session',
      signal: new AbortController().signal });
    assert.equal(launched(), 2, 'the environment started a replacement');
    replaced.resolve();
    await compaction;
    assert.ok((await collectOpenCodeTurn(session, openCodeTurn('After', 'after'))).events.length > 0);
    assert.equal(launched(), 2, 'the turn after ran on that replacement');
  } finally {
    await harness.dispose();
  }
});
