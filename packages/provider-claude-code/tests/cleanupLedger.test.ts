// ------------------------------------------------------------------------------------------------
//                cleanupLedger.test.ts - Close and disposal over one owed-work ledger: review 6 A's lifecycle shapes (checklist 7)
// ------------------------------------------------------------------------------------------------
// One regression per shape review 6 A found on r11: disposal sealing with work owed (an owed close, a rejected read, a failed stop
// registered while only reads were pending), cleanup started twice by a reentrant call, close returning past its deadline,
// completion before Claude Code's observed exit, disposal skipping its session's restore and reporting the wrong stop, and
// receipts at shutdown. The public shapes run through the real peer; the rest through the cleanup primitives themselves.

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createClaudeCodeCloseCycle } from '../src/node/session/closeCycle.js';
import { createClaudeCodeDisposer } from '../src/node/session/disposal.js';
import { createClaudeCodeLedger } from '../src/node/session/ledger.js';
import { createClaudeCodeModes } from '../src/node/session/modes.js';
import { createClaudeCodeProcessOwner } from '../src/node/session/process.js';
import { accepted, launched, modes, result, run } from './support/planPeer.js';
import { openRealPeer, until, userFramesIn } from './support/realPeer.js';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const code = (error: unknown) => (error as { reasonCode?: string; code?: string }).reasonCode ?? (error as { code?: string }).code;

function disposer(ledger = createClaudeCodeLedger(), overrides: Partial<Parameters<typeof createClaudeCodeDisposer>[0]> = {}) {
  const state = { sealed: false, attempts: 0 };
  const sessions = new Set<() => Promise<unknown>>();
  const dispose = createClaudeCodeDisposer({ ledger, sessions, reads: async () => undefined, deadlineMs: 1_000, unconfirmed: () => undefined,
    sealed: () => { state.sealed = true; }, ...overrides });
  return { dispose, sessions, ledger, state };
}

function cycle(overrides: Partial<Parameters<typeof createClaudeCodeCloseCycle>[0]> = {}) {
  let closeBy = 0;
  const within = <T>(operation: Promise<T>) => Promise.race([operation, new Promise<undefined>((resolve) => {
    setTimeout(resolve, Math.max(0, closeBy - Date.now()));
  })]);
  return createClaudeCodeCloseCycle({ run: (operation) => operation(), within, deadline: () => { closeBy = Date.now() + 100; },
    deadlineMs: () => 100, began: () => undefined, steps: async () => undefined, end: async () => true, owed: () => false,
    unconfirmed: () => undefined, incomplete: () => undefined, finished: () => undefined, ...overrides });
}

test('P1 3: a session close returning owed makes disposal owed, and it does not seal', async () => {
  const { dispose, sessions, state } = disposer();
  sessions.add(async () => ({ cleanup: 'owed' as const }));
  assert.deepEqual([await dispose(), state.sealed], [{ cleanup: 'owed' }, false]);
});

test('P1 3: a rejected read is owed work: disposal returns owed and does not seal', async () => {
  const { dispose, state } = disposer(undefined, { reads: () => Promise.reject(new Error('read failed')) });
  assert.deepEqual([await dispose(), state.sealed], [{ cleanup: 'owed' }, false]);
});

test('P1 3: a stop that fails while disposal waits only on reads is stopped again before the seal', async () => {
  let releaseRead!: () => void;
  const ledger = createClaudeCodeLedger();
  const { dispose, state } = disposer(ledger, { reads: () => new Promise<void>((resolve) => { releaseRead = resolve; }) });
  const disposing = dispose();
  await flush();
  let stops = 0;
  ledger.processes.add(async () => { stops += 1; return true; }).ended(false);
  await flush();
  releaseRead();
  assert.deepEqual([await disposing, stops, state.sealed], [{ cleanup: 'completed' }, 1, true]);
});

test('P1 4: a dispose started by the abort its own attempt runs joins that attempt', async () => {
  const controller = new AbortController();
  let attempts = 0;
  let nested: Promise<unknown> | undefined;
  const { dispose } = disposer(undefined, { begin: () => controller.abort(), reads: async () => { attempts += 1; } });
  controller.signal.addEventListener('abort', () => { nested = dispose(); });
  await Promise.all([dispose(), nested]);
  assert.equal(attempts, 1);
});

test('P1 4: close(true) re-entered synchronously with close(false) runs one attempt, with the first call\'s input', async () => {
  const steps: boolean[] = [];
  let nested: Promise<unknown> | undefined;
  let reentered = false;
  const closing = cycle({ began: () => {
    if (reentered) return;
    reentered = true;
    nested = closing.close(false);
  }, steps: async (opening) => { steps.push(opening); } });
  await Promise.all([closing.close(true), nested]);
  assert.deepEqual(steps, [true]);
});

test('P1 5: close returns by its deadline exactly, whatever a step waits on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  let returnedAt: number | undefined;
  const closing = cycle({ steps: () => new Promise(() => undefined) }).close().then((cleanup) => { returnedAt = Date.now(); return cleanup; });
  t.mock.timers.tick(100);
  await flush();
  assert.equal(returnedAt, 100);
  assert.deepEqual(await closing, { cleanup: 'owed' });
});

function owned(stopResult: (pid: number, stops: number) => boolean) {
  const children: { gone: () => void; stops: number }[] = [];
  const ledger = createClaudeCodeLedger();
  const owner = createClaudeCodeProcessOwner({ registry: ledger.processes, stderr: () => undefined, host: {
    start: () => {
      let gone!: () => void;
      const exited = new Promise<{ code: number; signal: null }>((resolve) => { gone = () => resolve({ code: 0, signal: null }); });
      children.push({ gone, stops: 0 });
      return { pid: children.length, stdin: new PassThrough(), stdout: new PassThrough(), exited,
        assertAlive: () => undefined, stderrBytes: () => 0, terminate: async () => undefined };
    },
    stop: async ({ pid }) => {
      const child = children[pid - 1]!;
      child.stops += 1;
      const ended = stopResult(pid, child.stops);
      if (ended) child.gone();
      return ended;
    },
  } });
  return { owner, children, ledger, spawn: () => owner.spawn({ command: 'claude', args: [], env: {}, signal: new AbortController().signal }) };
}

test('P1 6: a resume gate waits for Claude Code\'s observed exit, not a hand-back that could not confirm it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { owner, children, spawn } = owned(() => false);
  spawn();
  const closing = cycle({ end: owner.close, owed: owner.owed }).close();
  await flush();
  t.mock.timers.tick(3_000);
  assert.deepEqual(await closing, { cleanup: 'owed' });
  let mayResume = false;
  void owner.exited().then(() => { mayResume = true; });
  await flush();
  assert.equal(mayResume, false, 'the hand-back could not confirm the exit, so a resume still waits');
  children[0]!.gone();
  await flush();
  assert.equal(mayResume, true);
});

test('P1 6: a later close stops a late process whose first stop failed, never reusing a completed close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { owner, children, ledger, spawn } = owned((pid, stops) => !(pid === 2 && stops === 1));
  const closing = cycle({ end: owner.close, owed: owner.owed });
  spawn();
  children[0]!.gone();
  assert.deepEqual(await closing.close(), { cleanup: 'completed' });
  spawn();
  t.mock.timers.tick(3_000);
  await flush();
  assert.equal(ledger.processes.size(), 1, 'the late process\'s first stop failed: it stays registered');
  // The second close returns by its own deadline, owing the stop, which it makes; the next close then completes.
  const second = closing.close();
  await flush();
  t.mock.timers.tick(3_000);
  await flush();
  assert.deepEqual([await second, children[1]!.stops, ledger.processes.size()], [{ cleanup: 'owed' }, 2, 0]);
  assert.deepEqual(await closing.close(), { cleanup: 'completed' });
});

test('P1 8: disposal writes a plan turn\'s restore back before it stops Claude Code', { timeout: 20_000 }, async (t) => {
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')], set_permission_mode: [accepted(0), accepted(1)] },
    steps: [{ respond: 'set_permission_mode' }, { awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' },
      { write: result('prompt-1', 1) }, { respond: 'set_permission_mode' }] }, { limits: { interruptGraceMs: 500 } }, true);
  const opened = await peer.session();
  const planning = run(opened, 'turn-plan-dispose', 'plan');
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  const shutdown = await peer.instance.dispose();
  await planning;
  assert.deepEqual([shutdown, await modes(peer.traffic)], [{ cleanup: 'completed' }, ['plan', 'default']]);
});

test('P1 8: a turn refused after the instance\'s disposal reports the disposal, not the session\'s close', { timeout: 15_000 }, async (t) => {
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [] }, {}, true);
  const opened = await peer.session();
  await peer.instance.dispose();
  await assert.rejects(async () => run(opened, 'turn-after-dispose', 'default'), (error) => code(error) === 'claude_code_instance_disposed');
});

test('P1 8: steering refused after the session closed reports its close, not a turn not running', { timeout: 15_000 }, async (t) => {
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [] }, {}, true);
  const opened = await peer.session();
  await opened.close({ reason: 'shutdown' });
  if (opened.steering.kind !== 'supported') return assert.fail('steering is supported');
  const refused = await opened.steering.steerTurn({ turnId: 'stopped-turn', parts: [{ type: 'text', text: 'Go' }] } as never);
  assert.deepEqual([refused.status, 'error' in refused ? refused.error?.code : undefined], ['rejected', 'claude_code_session_closed']);
  await peer.instance.dispose();
});

test('P1 9: close takes over a restore already waiting on its pre-close timer: a later report is still settled and reported', async () => {
  let closing = false;
  const settledAfterClose: string[] = [];
  const writes: string[] = [];
  const controller = createClaudeCodeModes({
    write: async (mode) => { writes.push(mode); }, writable: () => true, closing: () => closing, graceMs: () => 30,
    changed: () => undefined, readable: () => true, restorable: () => true, unreadable: () => undefined,
    settledAfterClose: (answer) => { settledAfterClose.push(answer); }, exited: () => new Promise<void>(() => undefined),
  });
  const turn = {};
  controller.start('default');
  const planned = controller.plan(turn);
  await flush();
  controller.reported('plan');
  assert.equal(await planned, 'accepted');
  const release = controller.release(turn);
  await flush();
  assert.deepEqual(writes, ['plan', 'default']);
  closing = true;
  await controller.close();
  await release;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(settledAfterClose, [], 'the pre-close timer no longer decides it');
  controller.reported('default');
  assert.deepEqual(settledAfterClose, ['accepted']);
});

test('P1 9: Claude Code\'s observed exit settles a restore queued behind a write Claude never answered', async () => {
  let closing = false;
  let exit!: () => void;
  const exited = new Promise<void>((resolve) => { exit = resolve; });
  const settledAfterClose: string[] = [];
  const writes: string[] = [];
  const controller = createClaudeCodeModes({
    write: async (mode) => {
      writes.push(mode);
      if (mode === 'plan') {
        await exited;
        throw new Error('Claude Code ended without answering.');
      }
    },
    writable: () => true, closing: () => closing, graceMs: () => 30, changed: () => undefined, readable: () => true, restorable: () => true,
    unreadable: () => undefined, settledAfterClose: (answer) => { settledAfterClose.push(answer); }, exited: () => exited,
  });
  controller.start('default');
  void controller.plan({});
  await flush();
  closing = true;
  await controller.close();
  assert.deepEqual(writes, ['plan', 'default'], 'the turn still entering has its intent written back');
  let receipts = false;
  void controller.receipts().then(() => { receipts = true; });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(settledAfterClose, [], 'Claude may still answer while Claude Code runs');
  exit();
  await until(() => receipts, 1_000);
  assert.deepEqual(settledAfterClose, ['unconfirmed']);
});

test('P1 9: Claude\'s own error answer during the hand-back is its refusal, not a closed write', async () => {
  let closing = false;
  let refuse!: () => void;
  const outcomes: string[] = [];
  const controller = createClaudeCodeModes({
    write: (mode) => (mode === 'plan' ? Promise.resolve() : new Promise((_resolve, reject) => {
      refuse = () => reject(Object.assign(new Error('Claude refused the write'), { errorClass: 'control_request_failed' }));
    })),
    writable: () => true, closing: () => closing, graceMs: () => 30, changed: () => undefined, readable: () => true, restorable: () => true,
    unreadable: () => undefined, exited: () => new Promise(() => undefined),
    settledAfterClose: (outcome) => { outcomes.push(outcome); },
  });
  controller.start('default');
  const turn = {};
  const planned = controller.plan(turn);
  controller.reported('plan');
  assert.equal(await planned, 'accepted');
  closing = true;
  await controller.close();
  refuse();
  await flush();
  assert.deepEqual(outcomes, ['refused']);
});
