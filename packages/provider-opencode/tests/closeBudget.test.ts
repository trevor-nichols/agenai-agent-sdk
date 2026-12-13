// ------------------------------------------------------------------------------------------------
//                closeBudget.test.ts - Close puts settings back within its one deadline, whatever else waits (review 26 A, item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { rootEvent } from './support/compactionHarness.js';
import { createOpenCodeHarness, until } from './support/harness.js';
import { direct, LIMITS, RECORDED, selection, SESSION_PATH, writes } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const nativeFetch = globalThis.fetch;
const INBOX = 'msg_compaction_review26';
const running = (finish: boolean) => [{ ...rootEvent('session.inbox.enqueued', { inboxID: INBOX, item: { type: 'compaction' } }), gate: 'compact' },
  rootEvent('session.execution.started'), rootEvent('session.inbox.delivered', { inboxID: INBOX }),
  rootEvent('session.compaction.started', { reason: 'manual', inputID: INBOX }),
  ...(finish ? [rootEvent('session.compaction.ended', { reason: 'manual' }), rootEvent('session.execution.succeeded')] : [])];
const compact = (session: AgentProviderSession, onOutput: () => unknown = () => undefined) => Promise.resolve((session as unknown as {
  operations: { invokeOperation(input: unknown): Promise<unknown> } }).operations.invokeOperation({
  invocation: { invocationId: parseAgentOperationInvocationId('review26-compaction'), operationId: parseAgentOperationId('compact-session'),
    expectedRevision: 1, values: [] }, observationTurnId: 'review26' as never, onOutput })).catch((error: unknown) => error);
const agents = (harness: Parameters<typeof writes>[0]) => writes(harness, /\/agent$/u).map((entry) => entry.body.agent);

for (const kind of ['attached', 'spawned'] as const) {
  test(`close of a compaction whose output reader is paused, on a ${kind} server, settles it natively and puts the agent back`, { timeout: 10_000 }, async () => {
    const [delivered, resumeReader] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const diagnostics: string[] = [];
    const harness = await direct(kind, { ...RECORDED, events: [running(false)] } as never,
      { limits: { serverStartTimeoutMs: 700, requestTimeoutMs: 2500 }, onDiagnostic: (item) => diagnostics.push(item.reasonCode) });
    let task: Promise<unknown> | undefined;
    try {
      const session = await harness.resumeSession();
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      task = compact(session, async () => { delivered.resolve(); await resumeReader.promise; });
      await delivered.promise;
      await session.close({ reason: 'idle' });
      assert.deepEqual({ agents: agents(harness), notRestored: diagnostics.includes('opencode_settings_not_restored') },
        { agents: ['triage', 'build'], notRestored: false });
    } finally {
      resumeReader.resolve();
      await task;
      await harness.dispose();
    }
  });
}

test('close\'s deadline bounds its teardown too: a compaction receipt OpenCode holds back does not keep close past it', { timeout: 10_000 }, async () => {
  const serverStartTimeoutMs = 700;
  const deadline = 2 * serverStartTimeoutMs;
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const harness = await direct('spawned', { ...RECORDED, events: [running(true)] } as never, { limits: { serverStartTimeoutMs, requestTimeoutMs: 5000 },
    async fetch(url, init) {
      const answer = await nativeFetch(url, init);
      if (new URL(String(url)).pathname === `${SESSION_PATH}/compact` && init?.method === 'POST') {
        entered.resolve();
        await release.promise;
      }
      return answer;
    } });
  let task: Promise<unknown> | undefined;
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    task = compact(session);
    await entered.promise;
    const start = performance.now();
    const releaseReceipt = setTimeout(() => release.resolve(), deadline + 1100);
    try {
      await Promise.resolve(session.close({ reason: 'idle' })).catch(() => undefined);
      const elapsed = Math.round(performance.now() - start);
      assert.ok(elapsed < deadline + 600, `close took ${elapsed} ms with a ${deadline} ms deadline`);
    } finally {
      clearTimeout(releaseReceipt);
    }
  } finally {
    release.resolve();
    await task;
    await harness.dispose();
  }
});

test('close returns within its deadline while a spawned OpenCode shuts down with its own grace, which stops the tool it started in a group of its own, and disposal waits for it', { timeout: 15_000 }, async () => {
  const serverStartTimeoutMs = 400;
  const deadline = 2 * serverStartTimeoutMs;
  const harness = await direct('spawned', { ...RECORDED, detachedTool: { shutdownMs: 3 * deadline } } as never,
    { limits: { serverStartTimeoutMs, requestTimeoutMs: 2_500 } });
  const pids = (kind: string) => harness.requests().filter((entry) => entry.kind === kind).map((entry) => entry.pid as number);
  let disposed = false;
  try {
    const session = await harness.resumeSession();
    const started = performance.now();
    // OpenCode still in its grace at the deadline, close's cleanup is owed: it fails, retryably (Codex's review 39 A).
    const closed = await Promise.resolve(session.close({ reason: 'idle' })).then(() => 'closed', (error: { reasonCode?: string }) => error.reasonCode);
    assert.equal(closed, 'opencode_close_deadline_exceeded');
    const elapsed = Math.round(performance.now() - started);
    const [[server], [tool]] = [pids('launch'), pids('tool')];
    const atClose = { server: alive(server!), tool: alive(tool!) };
    disposed = true;
    await harness.dispose();
    // The provider signals OpenCode's group only: a tool in a group of its own ends only by OpenCode's shutdown.
    assert.deepEqual({ withinDeadline: elapsed < deadline + 300, atClose, afterDisposal: { server: alive(server!), tool: alive(tool!) } },
      { withinDeadline: true, atClose: { server: true, tool: true }, afterDisposal: { server: false, tool: false } }, `close took ${elapsed} ms with a ${deadline} ms deadline`);
  } finally {
    for (const pid of pids('tool').filter(alive)) process.kill(pid, 'SIGKILL');
    if (!disposed) await harness.dispose();
  }
});

test('close\'s deadline bounds its restore too: a put-back whose answer OpenCode holds past it is reported unconfirmed, never lost, and settles from that answer', { timeout: 15_000 }, async () => {
  const diagnostics: string[] = [];
  const release = Promise.withResolvers<void>();
  // A request timeout past the deadline: only the deadline ends close's wait for the put-back's answer.
  const limits = { serverStartTimeoutMs: 700, requestTimeoutMs: 5_000 };
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits, onDiagnostic: (item) => diagnostics.push(item.reasonCode),
    async fetch(url, init) {
      const answer = await nativeFetch(url, init);
      if (init?.method === 'POST' && new URL(String(url)).pathname === `${SESSION_PATH}/agent` && JSON.parse(String(init.body)).agent === 'build') {
        await release.promise;
      }
      return answer;
    } } });
  const deadline = 2 * limits.serverStartTimeoutMs;
  const releasing = setTimeout(() => release.resolve(), deadline + 2_000);
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    const started = performance.now();
    // Its deadline spent, an attached server's teardown cannot ask OpenCode whether it settled: close fails, to be retried.
    await Promise.resolve(session.close({ reason: 'idle' })).catch((error: Error) => assert.equal(error.name, 'OpenCodeTeardownError'));
    const elapsed = Math.round(performance.now() - started);
    assert.ok(elapsed < deadline + 600, `close took ${elapsed} ms with a ${deadline} ms deadline`);
    // Codex's review 39 A: unconfirmed at the deadline, its receipt open; OpenCode's later answer settles and is reported.
    assert.deepEqual({ unconfirmed: diagnostics.includes('opencode_setting_unconfirmed'), lost: diagnostics.includes('opencode_settings_not_restored') },
      { unconfirmed: true, lost: false }, 'the put-back close could not confirm is reported unconfirmed');
    release.resolve();
    await until(() => diagnostics.includes('opencode_settings_restored_late'), 'the put-back\'s answer, settled and reported');
  } finally {
    clearTimeout(releasing);
    release.resolve();
    await harness.dispose();
  }
});

test('close reaches the attached server again when it exits during close\'s catalog read, and puts the agent back through it', { timeout: 12_000 }, async () => {
  const diagnostics: string[] = [];
  let armed = false;
  let replaced: Promise<void> | undefined;
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits: LIMITS, onDiagnostic: (item) => diagnostics.push(item.reasonCode),
    async fetch(url, init) {
      if (armed && new URL(String(url)).pathname === '/api/agent') {
        armed = false;
        replaced = (async () => {
          await harness.server().stop();
          await until(() => diagnostics.includes('opencode_event_stream_failed'), 'the close connection failed');
          await harness.restartServer();
        })();
        await replaced;
        throw new TypeError('The attached OpenCode connection was reset');
      }
      return nativeFetch(url, init);
    } } });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    armed = true;
    await session.close({ reason: 'idle' });
    assert.ok(replaced, 'close entered its catalog read');
    await replaced;
    const report = await (await nativeFetch(new URL(SESSION_PATH, harness.server().url))).json() as { data: { agent?: string } };
    assert.deepEqual({ agent: report.data.agent, notRestored: diagnostics.includes('opencode_settings_not_restored') }, { agent: 'build', notRestored: false });
  } finally {
    await harness.dispose();
  }
});

test('close starts a spawned server again when it exits during close\'s catalog read, and puts the agent back through the replacement', { timeout: 12_000 }, async () => {
  const diagnostics: string[] = [];
  let armed = false;
  let oldProcess: number | undefined;
  const harness = await createOpenCodeHarness(RECORDED as never, { options: { limits: LIMITS, onDiagnostic: (item) => diagnostics.push(item.reasonCode),
    async fetch(url, init) {
      if (armed && new URL(String(url)).pathname === '/api/agent') {
        armed = false;
        oldProcess = children().at(-1);
        process.kill(oldProcess!, 'SIGKILL');
        await until(() => diagnostics.includes('opencode_process_exited'), 'the close server exited');
        throw new TypeError('OpenCode exited while close read its catalogs');
      }
      return nativeFetch(url, init);
    } } });
  const children = () => harness.requests().filter((entry) => entry.kind === 'launch').map((entry) => entry.pid as number);
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    armed = true;
    await session.close({ reason: 'idle' });
    assert.ok(oldProcess !== undefined && !alive(oldProcess), 'the session\'s server exited');
    assert.deepEqual({ running: children().filter(alive), agents: agents(harness), notRestored: diagnostics.includes('opencode_settings_not_restored') },
      { running: [], agents: ['triage', 'build'], notRestored: false });
    assert.ok(children().length >= 2, 'close launched a replacement');
  } finally {
    await harness.dispose();
  }
});
