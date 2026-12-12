// ------------------------------------------------------------------------------------------------
//                closeShutdown.test.ts - Every server the instance's own until its exit is observed (review 27 A, item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeHarness, until } from './support/harness.js';
import { settle } from './support/interruptibleTurn.js';
import { RECORDED, selection } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const nativeFetch = globalThis.fetch;
const signal = process.kill.bind(process);
const originalKill = process.kill;
const limits = { serverStartTimeoutMs: 400, requestTimeoutMs: 4_000 };
type Harness = Awaited<ReturnType<typeof createOpenCodeHarness>>;
const pids = (harness: Harness, kind: 'launch' | 'tool') => harness.requests().filter((row) => row.kind === kind).map((row) => row.pid as number);
/** `process.kill` failing the first SIGTERM (it does nothing) and the first SIGKILL (EIO) sent to `target`'s group. */
function failingFirstStop(target: () => number | undefined) {
  const sent = { terms: 0, kills: 0 };
  process.kill = function kill(pid: number, name?: string | number) {
    const group = target();
    if (group !== undefined && pid === -group) {
      if (name === 'SIGTERM' && ++sent.terms === 1) return true;
      if (name === 'SIGKILL' && ++sent.kills === 1) throw Object.assign(new Error('injected signal failure'), { code: 'EIO' });
    }
    return signal(pid, name);
  } as typeof process.kill;
  return sent;
}
/** Every `/api/info` while `stalled()` waits three seconds: a replacement's handshake close's deadline overtakes. */
const stalling = (stalled: () => boolean, entered: () => void) => async (url: string | URL | Request, init?: RequestInit) => {
  if (stalled() && new URL(String(url)).pathname === '/api/info') {
    entered();
    await delay(3_000, undefined, { signal: init!.signal! });
  }
  return nativeFetch(url, init);
};

for (const caller of ['disposal alone', 'disposal racing two closes'] as const) {
  test(`${caller} returns only once the spawned server and the tool it started in a group of its own have exited`, { timeout: 15_000 }, async () => {
    const harness = await createOpenCodeHarness({ ...RECORDED, detachedTool: { shutdownMs: 2_400 } } as never, { native: true, options: { limits } });
    try {
      const session = await harness.resumeSession();
      const [[server], [tool]] = [pids(harness, 'launch'), pids(harness, 'tool')];
      assert.ok(alive(server!) && alive(tool!), 'the session started both');
      // Each close fails retryably while the server's stop is owed past its deadline (Codex's review 39 A); disposal finishes it.
      const closes = caller === 'disposal alone' ? [] : [settle(session.close({ reason: 'idle' })), settle(session.close({ reason: 'shutdown' }))];
      await harness.instance.dispose();
      const atReturn = { server: alive(server!), tool: alive(tool!) };
      await Promise.allSettled(closes);
      assert.deepEqual(atReturn, { server: false, tool: false });
    } finally {
      await harness.dispose();
    }
  });
}

test('a stop that failed is tried again, and disposal returns once the server exited', { timeout: 17_000 }, async () => {
  const harness = await createOpenCodeHarness(RECORDED as never, { native: true, options: { limits } });
  let server: number | undefined;
  try {
    const session = await harness.resumeSession();
    [server] = pids(harness, 'launch');
    const sent = failingFirstStop(() => server);
    const started = performance.now();
    // Its server's stop still going at the deadline, close's cleanup is owed: it fails, retryably (Codex's review 39 A).
    assert.equal(await settle(session.close({ reason: 'idle' })), 'opencode_close_deadline_exceeded');
    const elapsed = Math.round(performance.now() - started);
    assert.ok(elapsed < 2 * limits.serverStartTimeoutMs + 400 && alive(server!), `close took ${elapsed} ms, its server still stopping`);
    await harness.instance.dispose();
    assert.deepEqual({ ...sent, alive: alive(server!) }, { terms: 2, kills: 2, alive: false });
  } finally {
    process.kill = originalKill;
    try { await harness.dispose(); } finally { if (server && alive(server)) signal(server, 'SIGKILL'); }
  }
});

test('a replacement close started is owned from its spawn: disposal waits for it and its tool, its handshake overtaken by the deadline', { timeout: 17_000 }, async () => {
  const diagnostics: string[] = [];
  let [stalled, entered] = [false, false];
  const harness = await createOpenCodeHarness({ ...RECORDED, detachedTool: { shutdownMs: 2_400 } } as never, { native: true, options: {
    limits: { serverStartTimeoutMs: 700, requestTimeoutMs: 4_000 }, onDiagnostic: (item) => diagnostics.push(item.reasonCode),
    fetch: stalling(() => stalled, () => { entered = true; }) } });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    const [first] = pids(harness, 'launch');
    signal(first!, 'SIGTERM');
    await until(() => !alive(first!) && diagnostics.includes('opencode_process_exited'), 'the first server shut down');
    stalled = true;
    const started = performance.now();
    assert.equal(await settle(session.close({ reason: 'idle' })), 'opencode_close_deadline_exceeded', 'the replacement still starting is owed');
    assert.ok(performance.now() - started < 1_800, 'the replacement kept close past its deadline');
    assert.equal(entered, true, 'close started a replacement and entered its handshake');
    await harness.instance.dispose();
    const [[, replacement], [, tool]] = [pids(harness, 'launch'), pids(harness, 'tool')];
    assert.deepEqual({ replacement: alive(replacement!), tool: alive(tool!) }, { replacement: false, tool: false });
  } finally {
    stalled = false;
    for (const pid of [...pids(harness, 'launch'), ...pids(harness, 'tool')].filter(alive)) signal(pid, 'SIGKILL');
    await harness.dispose();
  }
});

test('a replacement whose stop failed while it was still starting stays owned, and disposal tries the stop again', { timeout: 17_000 }, async () => {
  const diagnostics: string[] = [];
  let [stalled, entered] = [false, false];
  const harness = await createOpenCodeHarness(RECORDED as never, { native: true, options: {
    limits: { serverStartTimeoutMs: 650, requestTimeoutMs: 4_000 }, onDiagnostic: (item) => diagnostics.push(item.reasonCode),
    fetch: stalling(() => stalled, () => { entered = true; }) } });
  let first: number | undefined;
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    [first] = pids(harness, 'launch');
    signal(first!, 'SIGTERM');
    await until(() => !alive(first!) && diagnostics.includes('opencode_process_exited'), 'the first server shut down');
    const sent = failingFirstStop(() => { const last = pids(harness, 'launch').at(-1); return last === first ? undefined : last; });
    stalled = true;
    assert.equal(await settle(session.close({ reason: 'idle' })), 'opencode_close_deadline_exceeded', 'the replacement still starting is owed');
    assert.equal(entered, true, 'close started a replacement and entered its handshake');
    await harness.instance.dispose();
    const replacement = pids(harness, 'launch').at(-1)!;
    assert.notEqual(replacement, first);
    assert.deepEqual({ ...sent, alive: alive(replacement) }, { terms: 2, kills: 2, alive: false });
  } finally {
    process.kill = originalKill;
    stalled = false;
    for (const pid of pids(harness, 'launch').filter(alive)) signal(pid, 'SIGKILL');
    await harness.dispose();
  }
});
