// ------------------------------------------------------------------------------------------------
//                sessionModel.test.ts - Every schedule of a close against the real session on a Codex that keeps its own thread, checked from Codex's log - Dependencies: sessionModelRun, sessionModelOracle
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import type { Answer, Interrupt } from './support/sessionModelCodex.js';
import { fakeClock } from './support/fakeClock.js';
import { traceAfterCut, violations } from './support/sessionModelOracle.js';
import { runSchedule, type ModelClock } from './support/sessionModelRun.js';
import { describeSchedule, type Action, type Cut, type Prelude, type Schedule } from './support/sessionModelSchedule.js';

const ANSWERS: readonly Answer[] = ['accepted', 'refused', 'lost-applied', 'lost-dropped'];
const INTERRUPTS: readonly Interrupt[] = ['answer-then-end', 'end-then-answer', 'end-only', 'never'];
const PRELUDES: readonly Prelude[] = ['none', 'selected', 'moved', 'sandbox', 'sandbox-only', 'discarded'];
const ACTIONS: readonly Action[] = ['none', 'turn', 'plan', 'compaction'];
const REOPEN_STEPS = new Set<Cut>(['initialize', 'config/read', 'thread/resume']);

/** The frames an action can be held at: a reopen's steps where it opens a new process, then its own requests. */
function cutsOf(prelude: Prelude, action: Action): readonly Cut[] {
  if (action === 'none') return ['none'];
  const reopens = prelude === 'discarded' || (action !== 'compaction' && (prelude === 'sandbox' || prelude === 'sandbox-only'));
  const own: readonly Cut[] = action === 'compaction' ? ['thread/compact/start', 'running']
    : action === 'plan' ? ['turn/start', 'running', 'plan-return'] : ['turn/start', 'running'];
  return [...(reopens ? (['initialize', 'config/read', 'thread/resume'] as const) : []), ...own];
}

const plain = { answer: 'accepted', interrupt: 'answer-then-end', slow: false, again: false, atReceipt: false, observer: 'reads', late: false, stubborn: false,
  disposal: 'none', heldRelease: false, failedRelease: false, slowExit: false, slowStep: false, reporterThrows: false } as const;
/**
 * Codex's own public cleanup calls: its session's close alone, or with the instance's dispose begun in the same turn or
 * under way before it. The close reads no input; its reason and signal are the runtime's, in the runtime's alphabet.
 */
const CODEX_ACTIONS = ['none', 'with-close', 'independent'] as const;
/** Every way Codex can meet the close's own restore write. */
const TRANSPORT: readonly Answer[] = ['accepted', 'refused', 'write-error', 'burst', 'stream-lost'];
/** What listens inside the calls: nothing, a slow synchronous step, an observer that closes again, one that throws. */
const LISTENERS = ['none', 'slow', 'reentrant', 'throwing'] as const;
/** A slow step also holds the first session home's release: each call owes work, so each returns exactly at its deadline. */
const LISTENER_INPUT: Readonly<Record<(typeof LISTENERS)[number], Partial<Schedule>>> = {
  none: {}, slow: { slowStep: true, heldRelease: true }, reentrant: { again: true }, throwing: { reporterThrows: true },
};
const OBSERVERS = ['rejects', 'pauses'] as const;
const schedulesOf = (prelude: Prelude): Schedule[] => [...new Map(generated(prelude).map((schedule) => [JSON.stringify(schedule), schedule])).values()];
const generated = (prelude: Prelude): Schedule[] => [
  ...ACTIONS.flatMap((action) => cutsOf(prelude, action).flatMap((cut): Schedule[] => {
    if (cut === 'none') return [{ ...plain, prelude, action, cut }];
    if (cut === 'running') return INTERRUPTS.map((interrupt) => ({ ...plain, prelude, action, cut, interrupt }));
    // Codex's answer either way, with the close beginning as the frame arrives as well as once the session waits.
    return [...ANSWERS.map((answer) => ({ ...plain, prelude, action, cut, answer })),
      ...(['accepted', 'refused'] as const).map((answer) => ({ ...plain, prelude, action, cut, answer, atReceipt: true }))];
  })),
  // Each step the close waits on comes most of a deadline late, so only one deadline for all of them keeps it in time.
  ...(prelude === 'sandbox' ? [{ ...plain, prelude, action: 'turn', cut: 'initialize', slow: true } as const] : []),
  ...(prelude === 'discarded' ? [{ ...plain, prelude, action: 'compaction', cut: 'initialize', slow: true } as const] : []),
  ...(prelude === 'moved' ? [{ ...plain, prelude, action: 'turn', cut: 'running', interrupt: 'end-then-answer', slow: true } as const] : []),
  // A diagnostic observer closes the session again, and the caller closes it twice: one close, one report each.
  ...(prelude === 'moved' || prelude === 'discarded' ? [{ ...plain, prelude, action: 'none', cut: 'none', again: true } as const,
    { ...plain, prelude, action: 'turn', cut: 'running', again: true } as const] : []),
  ...(prelude === 'sandbox' ? [{ ...plain, prelude, action: 'turn', cut: 'initialize', again: true } as const] : []),
  // The old process, asked to stop for the reopen, ignores it and SIGTERM: the close returns at its deadline anyway, the
  // stop goes on in its grace, and no replacement opens past the deadline.
  ...(prelude === 'sandbox' || prelude === 'sandbox-only'
    ? (['turn', 'plan'] as const).map((action): Schedule => ({ ...plain, prelude, action, cut: 'stopping' })) : []),
  // The application's output observer rejects, or pauses, on the compaction's first event: the session names and ends
  // the compaction's native turn from Codex's own notifications.
  ...(['thread/compact/start', 'running'] as const).flatMap((cut) => OBSERVERS.map((observer): Schedule => ({ ...plain, prelude, action: 'compaction', cut, observer }))),
  // The session's process ignores its shutdown: the close returns at its deadline, and Codex's grace runs whole after it.
  ...(prelude === 'moved' || prelude === 'selected' ? (['none', 'turn'] as const).map((action): Schedule => ({
    ...plain, prelude, action, cut: action === 'none' ? 'none' : 'running', stubborn: true })) : []),
  // The plan return is answered past its own timeout, inside the close's deadline: that answer still settles it.
  ...(['accepted', 'refused'] as const).map((answer): Schedule => ({ ...plain, prelude, action: 'plan', cut: 'plan-return', answer, late: true })),
  // Codex's process exits at a reopen's step, or Codex meets the close's own restore write in any way, exiting on it
  // included: the close reaches Codex again while its deadline remains.
  ...ACTIONS.flatMap((action) => cutsOf(prelude, action).filter((cut) => REOPEN_STEPS.has(cut))
    .map((cut): Schedule => ({ ...plain, prelude, action, cut, answer: 'exit' }))),
  ...(prelude === 'moved' || prelude === 'sandbox' || prelude === 'discarded'
    ? [...ANSWERS, 'exit' as const].map((answer): Schedule => ({ ...plain, prelude, action: 'none', cut: 'restore', answer })) : []),
  // The instance's disposal begins in the close's own turn, or before it while an independent process keeps it under
  // way: the close is admitted, reaches Codex again where it must, and returns by its deadline, as the disposal does.
  ...(prelude === 'moved' || prelude === 'sandbox' || prelude === 'discarded' ? (['with-close', 'independent'] as const).flatMap((disposal): Schedule[] => [
    { ...plain, prelude, action: 'none', cut: 'none', disposal },
    ...(['accepted', 'exit'] as const).map((answer): Schedule => ({ ...plain, prelude, action: 'none', cut: 'restore', answer, disposal })),
    { ...plain, prelude, action: 'turn', cut: 'running', disposal },
  ]) : []),
  // The first process's session home release is held: each reopen goes on once that process exited.
  ...ACTIONS.flatMap((action) => cutsOf(prelude, action).filter((cut) => REOPEN_STEPS.has(cut))
    .map((cut): Schedule => ({ ...plain, prelude, action, cut, answer: 'exit', heldRelease: true }))),
  ...(prelude === 'moved' || prelude === 'sandbox' || prelude === 'discarded' ? (['exit', 'accepted'] as const).flatMap((answer) =>
    (['none', 'independent'] as const).map((disposal): Schedule => ({ ...plain, prelude, action: 'none', cut: 'restore', answer, heldRelease: true, disposal }))) : []),
  // The first process's session home release fails once: owed work, reported, while the disposal still admits the close.
  ...ACTIONS.flatMap((action) => cutsOf(prelude, action).filter((cut) => REOPEN_STEPS.has(cut))
    .map((cut): Schedule => ({ ...plain, prelude, action, cut, answer: 'exit', failedRelease: true }))),
  ...(prelude === 'moved' || prelude === 'sandbox' || prelude === 'discarded' ? (['exit', 'accepted'] as const).flatMap((answer) =>
    (['none', 'with-close', 'independent'] as const).map((disposal): Schedule => ({ ...plain, prelude, action: 'none', cut: 'restore', answer, failedRelease: true, disposal }))) : []),
  // Every stop returns its signal before the process exits: a reopen, the action's or the close's, waits for the exit.
  ...ACTIONS.flatMap((action) => cutsOf(prelude, action).filter((cut) => cut !== 'none').slice(0, 2)
    .map((cut): Schedule => ({ ...plain, prelude, action, cut, slowExit: true }))),
  ...(prelude === 'moved' || prelude === 'sandbox' || prelude === 'discarded' ? [
    ...(['accepted', 'exit'] as const).map((answer): Schedule => ({ ...plain, prelude, action: 'none', cut: 'restore', answer, slowExit: true })),
    { ...plain, prelude, action: 'none', cut: 'none', disposal: 'with-close', slowExit: true } as const,
    // Codex loses its output stream on the close's restore while its process runs on: the receipt stays open until
    // the exit, and settles then.
    { ...plain, prelude, action: 'none', cut: 'restore', answer: 'stream-lost' } as const,
    // The restore is answered past its request timeout, which is the close's deadline: the answer still settles it.
    ...(['accepted', 'refused'] as const).map((answer): Schedule => ({ ...plain, prelude, action: 'none', cut: 'restore', answer, late: true })),
    // Codex's own cleanup alphabet, whole: every action against every transport behaviour and every listener behaviour.
    ...CODEX_ACTIONS.flatMap((disposal) => TRANSPORT.flatMap((answer) => LISTENERS.map((listener): Schedule => ({
      ...plain, prelude, action: 'none', cut: 'restore', answer, disposal, ...LISTENER_INPUT[listener] })))),
  ] : []),
];

async function failuresOf(schedules: readonly Schedule[], clock: ModelClock): Promise<string[]> {
  const failures: string[] = [];
  const run = async (queue: Schedule[], workers: number) => Promise.all(Array.from({ length: workers }, async () => {
    for (let schedule = queue.shift(); schedule; schedule = queue.shift()) {
      const observation = await runSchedule(schedule, clock);
      const problems = violations(observation);
      if (problems.length > 0) failures.push(`${describeSchedule(schedule)}: ${problems.join('; ')}\n    ${traceAfterCut(observation)}`);
    }
  }));
  // A slow step moves the one clock every schedule shares, so each runs alone.
  await run(schedules.filter((schedule) => !schedule.slowStep), 4);
  await run(schedules.filter((schedule) => schedule.slowStep), 1);
  return failures.sort();
}

test("Codex's cleanup alphabet is written whole: its actions, every transport behaviour and every listener behaviour", () => {
  assert.deepEqual([CODEX_ACTIONS, TRANSPORT, LISTENERS], [['none', 'with-close', 'independent'],
    ['accepted', 'refused', 'write-error', 'burst', 'stream-lost'], ['none', 'slow', 'reentrant', 'throwing']]);
  const generated = schedulesOf('moved').filter((schedule) => schedule.cut === 'restore' && TRANSPORT.includes(schedule.answer));
  for (const disposal of CODEX_ACTIONS) for (const answer of TRANSPORT) for (const listener of LISTENERS) {
    const input = { disposal, answer, ...LISTENER_INPUT[listener] };
    assert.ok(generated.some((schedule) => Object.entries(input).every(([key, value]) => schedule[key as keyof Schedule] === value)),
      `${disposal} · ${answer} · ${listener} generated`);
  }
});

for (const prelude of PRELUDES) {
  test(`the session model after prelude ${prelude}: every close keeps to what Codex's log allows`, { timeout: 240_000 }, async (t) => {
    // Every deadline is checked exactly: time moves only while nothing else can run.
    fakeClock(t);
    const schedules = schedulesOf(prelude);
    const failures = await failuresOf(schedules, { advance: (ms) => t.mock.timers.tick(ms) });
    assert.equal(failures.length, 0, `${failures.length} of ${schedules.length} schedules:\n  ${failures.join('\n  ')}`);
  });
}
