// ------------------------------------------------------------------------------------------------
//                sessionCloseReach.test.ts - A close reaches Codex again after an exit or a discarded process, keeps the resume it took over, and disposal joins it - Dependencies: movedSession, sessionModelCodex
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import type { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { CODEX_MESSAGE_BACKLOG_LIMIT } from '../src/node/messageBacklog.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { movedSession, notRestored, writesAfter } from './support/movedSession.js';
import { settleWithin } from './support/providerExecutionReader.js';

// ------------------------------------------------------------------------------------------------
//                A Process That Exits Under The Close
// ------------------------------------------------------------------------------------------------

for (const cut of ['config/read', 'thread/resume', 'thread/settings/update'] as const) {
  test(`a process that exits at ${cut} during the close is replaced while the deadline remains, and the restore lands`, async (t) => {
    const { session, world, turn, reasons } = await movedSession(t, 1_200);
    // At the reopen's own steps the exit is the replacement's; at the restore it is the session's process.
    const duringReplacement = cut !== 'thread/settings/update';
    const generation = duringReplacement ? 2 : 1;
    world.hold = (frame) => frame.generation === generation && frame.method === cut;
    let replacing: Promise<unknown> | undefined;
    if (duringReplacement) {
      await applySelection(session, 'sandbox_mode', 'danger-full-access');
      replacing = turn('replace').catch(() => undefined);
      await settleWithin(world.holding.promise, `the replacement's ${cut}`);
    }
    const closing = Promise.resolve(session.close({ reason: 'other' }));
    if (!duringReplacement) await settleWithin(world.holding.promise, 'the restore write');
    world.processes[generation - 1]!.codex.exit(1);
    await settleWithin(closing, 'the close');
    await replacing;
    // Codex keeps the moved setting on its thread across the exit, so only a restore through a new process returns it.
    assert.deepEqual({ processes: world.processes.length, approval: world.thread().approval, notRestored: notRestored(reasons) },
      { processes: generation + 1, approval: 'on-request', notRestored: 0 });
  });
}

test('a close after a failed turn discarded the process reaches Codex through one of its own, and the restore lands', async (t) => {
  const { session, world, turn, reasons } = await movedSession(t, 650);
  world.hold = (frame) => frame.generation === 1 && frame.method === 'turn/start';
  const losing = turn('lose-before-close').catch(() => undefined);
  await settleWithin(world.holding.promise, 'the turn start');
  world.held.shift()!.release('exit');
  await settleWithin(losing, 'the failed turn');
  await settleWithin(session.close({ reason: 'other' }), 'the close');
  assert.deepEqual({ processes: world.processes.length, approval: world.thread().approval, notRestored: notRestored(reasons) },
    { processes: 2, approval: 'on-request', notRestored: 0 });
});

// ------------------------------------------------------------------------------------------------
//                The Opening The Close Took Over
// ------------------------------------------------------------------------------------------------

test('a cancel of the turn that started a reopen cannot end the resume the close took over', async (t) => {
  const { session, world, turn, reasons } = await movedSession(t, 650);
  await applySelection(session, 'sandbox_mode', 'danger-full-access');
  world.hold = (frame) => frame.generation === 2 && frame.method === 'thread/resume';
  const cancel = new AbortController();
  const replacing = turn('cancel-adopted-replacement', cancel.signal).catch(() => undefined);
  await settleWithin(world.holding.promise, 'the replacement to send its resume');
  const replacement = world.processes[1]!;
  replacement.codex.ignoreShutdown();
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  cancel.abort();
  try {
    await delay(60);
    const inputEnded = replacement.inputEnded;
    world.held.shift()!.release('accepted');
    await settleWithin(closing, 'the close');
    assert.deepEqual({ inputEnded, approval: world.thread().approval, notRestored: notRestored(reasons) },
      { inputEnded: false, approval: 'on-request', notRestored: 0 });
  } finally {
    replacement.codex.exit(0);
    await Promise.allSettled([closing, replacing]);
  }
});

test("disposal during a reopen the close took over waits for it, so Codex's refusal of the resume settles within the close", async (t) => {
  const { harness, session, world, turn, reasons } = await movedSession(t, 650);
  await applySelection(session, 'sandbox_mode', 'danger-full-access');
  world.hold = (frame) => frame.generation === 2 && frame.method === 'thread/resume';
  const replacing = turn('replace').catch(() => undefined);
  await settleWithin(world.holding.promise, 'the replacement resume');
  const replacement = world.processes[1]!;
  replacement.codex.ignoreShutdown();
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  const disposal = harness.instance.dispose();
  try {
    await delay(60);
    const inputEnded = replacement.inputEnded;
    world.held.shift()!.release('refused');
    await settleWithin(closing, 'the close');
    assert.deepEqual({ inputEnded, refused: world.log.some((row) => row.kind === 'answered' && row.refused && row.generation === 2) },
      { inputEnded: false, refused: true });
  } finally {
    replacement.codex.exit(0);
    await Promise.allSettled([closing, disposal, replacing]);
  }
  // A refusal is Codex's answer: the thread cannot be reached, and the close says so.
  assert.equal(notRestored(reasons), 1);
});

// ------------------------------------------------------------------------------------------------
//                A Compaction Start Behind A Full Queue
// ------------------------------------------------------------------------------------------------

test('a close that begins while the instance disposes is joined before its process is sealed, and its restore lands', async (t) => {
  const { session, world, harness, reasons } = await movedSession(t, 1_200);
  world.hold = (frame) => frame.method === 'thread/settings/update';
  // The instance's disposal has already joined the closes under way, none, when this close begins.
  const disposing = harness.dispose();
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  await settleWithin(world.holding.promise, 'the restore write');
  await delay(50);
  world.held.shift()!.release('accepted');
  await settleWithin(closing, 'the close');
  await settleWithin(disposing, 'the disposal');
  assert.deepEqual({ approval: world.thread().approval, notRestored: notRestored(reasons) }, { approval: 'on-request', notRestored: 0 });
});

test('a close that begins just after disposal began, which stopped its process, restores through a process of its own', async (t) => {
  const { session, world, harness, reasons } = await movedSession(t, 650);
  // Disposal stops every process no close holds as it starts; the close registered right after keeps the right to reopen.
  const disposing = Promise.resolve(harness.instance.dispose());
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  await settleWithin(Promise.all([disposing, closing]), 'the close and the disposal');
  assert.deepEqual({ firstStopped: world.processes[0]!.inputEnded, processes: world.processes.length, approval: world.thread().approval,
    notRestored: notRestored(reasons) }, { firstStopped: true, processes: 2, approval: 'on-request', notRestored: 0 });
});

test('a close that begins once disposal completed opens no process, and reports the setting it could not return', async (t) => {
  const { session, world, harness, reasons } = await movedSession(t, 650);
  await settleWithin(Promise.resolve(harness.instance.dispose()), 'the disposal');
  await settleWithin(Promise.resolve(session.close({ reason: 'other' })), 'the close');
  assert.deepEqual({ processes: world.processes.length, approval: world.thread().approval, notRestored: notRestored(reasons) },
    { processes: 1, approval: 'never', notRestored: 1 });
});

test("a close reads past a full ingress queue to find the compaction's turn/started behind it, and ends that turn first", async (t) => {
  const { session, world, compaction, process, reasons } = await movedSession(t, 600);
  const consume = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  world.turnsRun = true;
  world.warnBeforeCompaction = true;
  world.hold = (frame) => frame.method === 'thread/compact/start';
  const pipe = process().process.stdout as PassThrough;
  const write = pipe.write.bind(pipe);
  const start = Promise.withResolvers<string>();
  pipe.write = (chunk: string) => {
    if (JSON.parse(chunk).method === 'turn/started') { start.resolve(chunk); return true; }
    return write(chunk);
  };
  const operation = compaction(async (output) => {
    if (output.kind !== 'event') return;
    entered.resolve();
    await consume.promise;
  }).catch(() => undefined);
  try {
    await settleWithin(world.holding.promise, 'the compaction request');
    world.held.shift()!.release('accepted');
    await settleWithin(entered.promise, 'the paused application');
    const started = await settleWithin(start.promise, "the compaction's native start");
    const filler = `${JSON.stringify({ method: 'thread/name/updated', params: { threadId: 'other', threadName: 'background thread' } })}\n`;
    write(filler.repeat(CODEX_MESSAGE_BACKLOG_LIMIT + 10));
    await delay(100);
    write(started);
    const cutoff = world.log.length;
    await settleWithin(session.close({ reason: 'other' }), 'the close');
    assert.deepEqual({ methods: writesAfter(world, cutoff).map(([method]) => method), notRestored: notRestored(reasons) },
      { methods: ['turn/interrupt', 'thread/settings/update'], notRestored: 0 });
  } finally {
    consume.resolve();
    await settleWithin(operation, 'the compaction to settle');
  }
});
