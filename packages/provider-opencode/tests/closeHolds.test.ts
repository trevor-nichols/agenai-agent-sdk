// ------------------------------------------------------------------------------------------------
//                closeHolds.test.ts - Every request close and disposal send, each answer held past the deadline or for good, and each server's exit held (item 7, review 27 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, until, untilOpenCodeDisposed } from './support/harness.js';
import { RECORDED, SESSION_PATH, selection } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const nativeFetch = globalThis.fetch;
const DEADLINE = 800;
const MARGIN = 400;
const limits = { serverStartTimeoutMs: DEADLINE / 2, requestTimeoutMs: 3_000 };
/**
 * Close's deadline when its server is lost (review 32 A's flaky read): an attached OpenCode is back after `OUTAGE` and its
 * process's start, which load stretches, and close reaches again after pauses doubling to 500 ms (`closeReach.ts`), so
 * one that came back just after an attempt is reached a pause later: the deadline covers the outage, a slow start and
 * that pause, with close's own work after it.
 */
const LOST_DEADLINE = 2_400;
const KINDS = ['attached', 'spawned'] as const;
type Kind = (typeof KINDS)[number];
type Hold = Readonly<{ key: string; mode: 'past the deadline' | 'until its own timeout' | 'lost' }>;
/** How long an attached OpenCode lost during a request stays away before it is back at its address. */
const OUTAGE = 200;
const WRITES = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
/** A request as close sends it, whatever session, message or request it names. */
const keyOf = (method: string, url: string) => `${method} ${new URL(url).pathname.replace(/\/(?:ses|msg|per|que|prt)_[^/]+/gu, '/:id')}`;
const unhandled: unknown[] = [];
process.on('unhandledRejection', (reason) => { unhandled.push(reason); });
const aborted = (signal: AbortSignal | null | undefined) => new Promise<void>((resolve) => {
  if (!signal || signal.aborted) return resolve();
  signal.addEventListener('abort', () => resolve(), { once: true });
});

type Held = { write: boolean; released: boolean; consumed: boolean; abortedEarly: boolean };
/**
 * The member's selection, then close and the instance's disposal, on `kind`. With `hold`, the first request close or
 * disposal sends under that key reaches OpenCode, and its answer is held: past close's deadline, or until the request's
 * own timeout ends it; or, `lost`, its server is lost as it is sent: an attached one back at its address after `OUTAGE`,
 * a spawned one killed, for close to start again. `exitHeld`: the spawned OpenCode takes three deadlines to shut down,
 * stopping its own tool.
 */
async function scene(kind: Kind, hold?: Hold, exitHeld = false) {
  let closing = false;
  const keys = new Set<string>();
  let held: Held | undefined;
  let back: Promise<void> | undefined;
  const warned: string[] = [];
  const release = Promise.withResolvers<void>();
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const key = keyOf(init?.method ?? 'GET', String(url));
    if (!closing) return nativeFetch(url, init);
    keys.add(key);
    if (!hold || held || key !== hold.key) return nativeFetch(url, init);
    if (hold.mode === 'lost') {
      held = { write: WRITES.has(init?.method ?? 'GET'), released: true, consumed: true, abortedEarly: false };
      if ('restartServer' in harness) {
        const attached = harness;
        await attached.server().stop();
        back = new Promise((resolve) => setTimeout(resolve, OUTAGE)).then(() => attached.restartServer());
      } else for (const pid of pids().filter(alive)) process.kill(pid, 'SIGKILL');
      return nativeFetch(url, init);
    }
    const record: Held = held = { write: WRITES.has(init?.method ?? 'GET'), released: false, consumed: false, abortedEarly: false };
    // On the wire only a read's own timeout may end it: never a stop, a disposal or a caller's abort, and a write nothing.
    const sent = performance.now();
    init?.signal?.addEventListener('abort', () => { if (performance.now() - sent < limits.requestTimeoutMs - 100) record.abortedEarly = true; }, { once: true });
    const response = await nativeFetch(url, init);
    await (hold.mode === 'past the deadline' ? Promise.race([release.promise, aborted(init?.signal)]) : aborted(init?.signal));
    if (init?.signal?.aborted) throw init.signal.reason;
    record.released = true;
    if (response.headers.get('content-type')?.includes('text/event-stream')) return response;
    const body = new Uint8Array(await response.arrayBuffer());
    const answer = { status: response.status, statusText: response.statusText, headers: response.headers };
    // A status with no body (204) is read by its status alone.
    if ([101, 204, 205, 304].includes(response.status)) {
      record.consumed = true;
      return new Response(null, answer);
    }
    return new Response(new ReadableStream({ pull(controller) { record.consumed = true; controller.enqueue(body); controller.close(); } }), answer);
  };
  const options = { limits: hold?.mode === 'lost' ? { ...limits, closeTimeoutMs: LOST_DEADLINE } : limits, fetch, onDiagnostic: (entry: { reasonCode: string }) => { warned.push(entry.reasonCode); } };
  const scenario = { ...RECORDED, ...(exitHeld ? { detachedTool: { shutdownMs: 3 * DEADLINE } } : {}) } as never;
  const harness = kind === 'attached' ? await createOpenCodeAttachHarness(scenario, { options })
    : await createOpenCodeHarness(scenario, { native: true, options });
  const pids = () => harness.requests().filter((row) => row.kind === 'launch' || row.kind === 'tool').map((row) => row.pid as number);
  const before = unhandled.length;
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    closing = true;
    const started = performance.now();
    const closed = await Promise.resolve(session.close({ reason: 'idle' })).then(() => 'closed', (error: { reasonCode?: string }) => error.reasonCode ?? String(error));
    const closeMs = Math.round(performance.now() - started);
    setTimeout(() => release.resolve(), Math.max(0, DEADLINE + 300 - closeMs));
    if (hold?.mode === 'past the deadline' && held) await until(() => held!.released, 'the held answer to be given back', (DEADLINE + 2_000) / 10);
    await back;
    const agent = 'restartServer' in harness && hold?.mode === 'lost'
      ? (await (await nativeFetch(new URL(SESSION_PATH, harness.server().url))).json() as { data: { agent: string } }).data.agent : undefined;
    const disposal = await Promise.resolve(harness.instance.dispose()).then(() => 'disposed', (error: unknown) => String(error));
    // Disposal returns by its own deadline; what it still waits on (a held answer) ends before any process is checked.
    await untilOpenCodeDisposed(harness.instance);
    const running = kind === 'spawned' ? pids().filter(alive) : [];
    return { keys, closeMs, closed, agent, warned, held, running, disposal, unhandled: unhandled.length - before };
  } finally {
    release.resolve();
    await back;
    for (const pid of pids().filter(alive)) process.kill(pid, 'SIGKILL');
    await harness.dispose();
  }
}

const sent = new Map<Kind, readonly string[]>();
for (const kind of KINDS) {
  const { keys } = await scene(kind);
  sent.set(kind, [...keys].sort());
}

test('close and disposal send requests to hold, on both servers', () => {
  for (const kind of KINDS) assert.ok((sent.get(kind) ?? []).some((key) => key.startsWith('POST ')), `${kind}: ${JSON.stringify(sent.get(kind))}`);
});

describe('each request close and disposal send, its answer held', { concurrency: 4 }, () => {
  for (const kind of KINDS) {
    for (const key of sent.get(kind) ?? []) {
      // A write has no timeout of its own: OpenCode's answer or its server's exit settles it (item 7, review 31 A).
      const modes = WRITES.has(key.split(' ')[0]!) ? ['past the deadline'] as const : ['past the deadline', 'until its own timeout'] as const;
      for (const mode of modes) {
        test(`${kind}: ${key}, held ${mode}: close returns in time, disposal waits for every process it started, a write answered later settles`,
          { timeout: 20_000 }, async () => {
            const run = await scene(kind, { key, mode });
            assert.ok(run.closeMs < DEADLINE + MARGIN, `close took ${run.closeMs} ms with a ${DEADLINE} ms deadline`);
            assert.deepEqual({ running: run.running, unhandled: run.unhandled, abortedEarly: run.held?.abortedEarly ?? false },
              { running: [], unhandled: 0, abortedEarly: false });
            // An attached OpenCode withholding its answer until the request's own timeout leaves the teardown unconfirmed:
            // the instance's disposal reports it, to be retried, or returns at its own deadline (review 29 A), the
            // connection released once the request's timeout ends it.
            if (kind === 'attached' && mode === 'until its own timeout') {
              assert.match(run.disposal, /^(?:disposed|Error: opencode_instance_(?:cleanup_failed|dispose_deadline_exceeded))$/u);
            }
            else assert.equal(run.disposal, 'disposed');
            if (run.held?.write && mode === 'past the deadline') {
              assert.deepEqual({ released: run.held.released, consumed: run.held.consumed }, { released: true, consumed: true },
                'the write\'s answer, given back after the deadline, was read');
            }
          });
      }
    }
  }
  for (const kind of KINDS) {
    for (const key of sent.get(kind) ?? []) {
      // A write an attached OpenCode lost as it was sent has no answer, and that server's exit is never observed: close
      // and disposal return at their deadlines with it owed (item 7, review 34 A); a spawned OpenCode's exit settles it.
      const owed = kind === 'attached' && !key.startsWith('GET ');
      test(`${kind}: ${key}, its server lost as it is sent: close reaches it again, restores and returns in time, and disposal ${owed
        ? 'returns at its deadline with the write owed' : 'completes'}`, { timeout: 20_000 }, async () => {
        const run = await scene(kind, { key, mode: 'lost' });
        assert.ok(run.closeMs < LOST_DEADLINE + MARGIN, `close took ${run.closeMs} ms with a ${LOST_DEADLINE} ms deadline`);
        assert.deepEqual({ closed: run.closed, notRestored: run.warned.includes('opencode_settings_not_restored'), agent: run.agent,
          running: run.running, disposal: run.disposal, unhandled: run.unhandled },
        { closed: owed ? 'opencode_close_deadline_exceeded' : 'closed', notRestored: false, agent: kind === 'attached' ? 'build' : undefined, running: [],
          disposal: owed ? 'Error: opencode_instance_dispose_deadline_exceeded' : 'disposed', unhandled: 0 });
      });
    }
  }
  test('spawned: OpenCode\'s own exit held past the deadline: close returns in time, and disposal waits for it and the tool it stops', { timeout: 20_000 }, async () => {
    const run = await scene('spawned', undefined, true);
    assert.ok(run.closeMs < DEADLINE + MARGIN, `close took ${run.closeMs} ms with a ${DEADLINE} ms deadline`);
    assert.deepEqual({ running: run.running, disposal: run.disposal, unhandled: run.unhandled }, { running: [], disposal: 'disposed', unhandled: 0 });
  });
});

/**
 * A running turn OpenCode ends only once interrupted, and the instance's disposal while its native interrupt fails
 * `failures` times: disposal keeps interrupting until OpenCode reports the execution ended (attached), or the server's
 * exit ends it (spawned).
 */
async function interruptedDisposal(kind: Kind, failures: number) {
  let failing = failures;
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST' && new URL(String(url)).pathname === `${SESSION_PATH}/interrupt` && failing > 0) {
      failing -= 1;
      return new Response(JSON.stringify({ error: 'interrupt failed' }), { status: 500, headers: { 'content-type': 'application/json' } });
    }
    return nativeFetch(url, init);
  };
  const events = [[...openCodeSyntheticTurn([], 'msg_holds_interrupt').slice(0, -1),
    { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: OPENCODE_TEST_SESSION } } }]];
  const scenario = { ...RECORDED, events } as never;
  const options = { limits: { ...limits, serverStartTimeoutMs: 1_250 }, fetch };
  const harness = kind === 'attached' ? await createOpenCodeAttachHarness(scenario, { options }) : await createOpenCodeHarness(scenario, { native: true, options });
  const pids = () => harness.requests().filter((row) => row.kind === 'launch' || row.kind === 'tool').map((row) => row.pid as number);
  let outputs: AsyncIterator<unknown> | undefined;
  try {
    const session = await harness.resumeSession();
    outputs = session.startTurn(openCodeTurn('Wait for interruption')).outputs[Symbol.asyncIterator]();
    for (let step = await outputs.next(); !step.done; step = await outputs.next()) {
      if ((step.value as { kind?: string; event?: { type?: string } }).event?.type === 'turn.started') break;
    }
    const disposal = await Promise.resolve(harness.instance.dispose()).then(() => 'disposed', (error: unknown) => String(error));
    const running = 'restartServer' in harness
      ? Object.hasOwn((await (await nativeFetch(new URL('/api/session/active', harness.server().url))).json() as { data: object }).data, OPENCODE_TEST_SESSION)
      : pids().some(alive);
    const interrupts = harness.requests().filter((row) => row.method === 'POST' && row.path === `${SESSION_PATH}/interrupt`).length;
    return { disposal, running, interrupts, failed: failures - failing };
  } finally {
    await Promise.resolve(outputs?.return?.()).catch(() => undefined);
    for (const pid of pids().filter(alive)) process.kill(pid, 'SIGKILL');
    await harness.dispose();
  }
}

for (const failures of [1, 2]) {
  test(`attached: OpenCode's interrupt fails ${failures === 1 ? 'once' : 'twice'}: disposal keeps interrupting until OpenCode reports the execution ended`,
    { timeout: 30_000 }, async () => {
      const run = await interruptedDisposal('attached', failures);
      // Every failed interrupt was answered by the test, so only the one that settled the execution reached OpenCode.
      assert.deepEqual({ disposal: run.disposal, running: run.running, failed: run.failed, reached: run.interrupts >= 1 },
        { disposal: 'disposed', running: false, failed: failures, reached: true });
    });
  test(`spawned: OpenCode's interrupt fails ${failures === 1 ? 'once' : 'twice'}: disposal ends the execution with its server's exit`, { timeout: 30_000 }, async () => {
    const run = await interruptedDisposal('spawned', failures);
    assert.deepEqual({ disposal: run.disposal, running: run.running }, { disposal: 'disposed', running: false });
  });
}

test('no rejection went unhandled across every hold', () => {
  assert.deepEqual(unhandled, []);
});
