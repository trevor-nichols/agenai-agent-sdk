// ------------------------------------------------------------------------------------------------
//                lifecycleEnumerator.test.ts - The public close and dispose over generated harness behaviour, against item 7 (checklist 7)
// ------------------------------------------------------------------------------------------------
// Each plan runs the real driver (support/compositionWorld.ts) configured with the model's own deadlines, and the model checks the
// record after every millisecond of fake time: every call (repeated and reentrant ones included) returns by its own deadline exactly;
// `completed` only with every Claude Code process gone and no stop still running, `owed` only with something owed (and never by a
// disposal that left a failed stop unretried); a plan turn that
// Claude ended has its restore written before the session's process is stopped (one Claude never ends keeps its mode: a restore
// would widen what the still-running turn may do), as has one still entering (its plan write held, or answered unreported); a restore's receipt left open at close is settled by
// Claude Code's observed exit, never before it; a group confirmed ended is never signalled again; a resume starts its Claude Code only
// once every earlier one of the conversation has exited; one interrupt and one restore, however cleanup is entered again; and a
// later call reports the stop that ended the session (the instance's disposal, else the session's close).

import assert from 'node:assert/strict';
import test from 'node:test';

import { temporaryDirectory } from './support/harness.js';
import {
  runComposition, type CompositionPlan, type CompositionRecord, type StopScript, type WriteAnswer,
} from './support/compositionWorld.js';

const RECEIPT_AT_EXIT = 'claude_code_mode_restore_ended_unconfirmed';
const STOPS: readonly StopScript[] = ['ok', 'fail1', 'survive', 'reject', 'hang'];
const ANSWERS: readonly WriteAnswer[] = ['answer', 'silent', 'refuse', 'hold', 'lost', 'transport'];
const ORDERS: readonly CompositionPlan['order'][] = ['close', 'dispose', 'close-then-dispose', 'close-twice'];
const BASE: CompositionPlan = {
  plan: true, turn: 'running', restore: 'answer', interrupt: 'answer', stop: 'ok', quits: true, late: 'none', resume: false, read: 'none',
  order: 'close', reenter: 'none',
};

function* plans(): Generator<CompositionPlan> {
  for (const stop of STOPS) for (const quits of [true, false]) for (const order of ORDERS) yield { ...BASE, stop, quits, order };
  for (const stop of STOPS) for (const order of ORDERS) yield { ...BASE, stop, read: 'held', order };
  // A process registered while disposal waits only on a read (an SDK spawn after the session's close): stopped again before the seal.
  for (const order of ['dispose', 'close-then-dispose'] as const) yield { ...BASE, read: 'held', late: 'after', order };
  for (const restore of ANSWERS) for (const interrupt of ['answer', 'hold', 'lost'] as const) for (const order of ['close', 'dispose'] as const) {
    yield { ...BASE, restore, interrupt, order };
  }
  for (const late of ['during', 'after'] as const) for (const order of ORDERS) yield { ...BASE, late, order };
  for (const stop of STOPS) for (const quits of [true, false]) yield { ...BASE, stop, quits, resume: true };
  for (const restore of ['answer', 'silent'] as const) for (const order of ORDERS) yield { ...BASE, turn: 'entering', restore, order };
  // Still entering with its plan write answered but unreported: close's own release writes the restore after it took over the receipts.
  for (const restore of ['answer', 'silent'] as const) for (const order of ORDERS) yield { ...BASE, turn: 'unconfirmed', restore, order };
  for (const order of ORDERS) yield { ...BASE, restore: 'silent', quits: false, order };
  for (const reenter of ['close', 'dispose'] as const) for (const order of ORDERS) yield { ...BASE, reenter, order, restore: 'refuse' };
  for (const order of ORDERS) yield { ...BASE, plan: false, order };
}

/** Item 7's rules at one step: what each call returned, and when. */
function check(plan: CompositionPlan, seen: WeakSet<object>) {
  const name = JSON.stringify(plan);
  return (record: CompositionRecord, now: number) => {
    for (const call of record.calls) {
      if (call.returned === undefined) {
        if (now > call.at + call.bound) record.violations.push(`${name}: a ${call.kind} called at ${call.at} has not returned by its deadline`);
        continue;
      }
      if (seen.has(call)) continue;
      seen.add(call);
      if (call.returned > call.at + call.bound) record.violations.push(`${name}: a ${call.kind} returned at ${call.returned}, past ${call.at + call.bound}`);
      // A session's close answers for its own processes; the instance's dispose for every one, its reads' included.
      const owned = record.procs.filter((proc) => call.kind === 'dispose' || proc.role === 'session' || proc.role === 'late');
      const running = owned.filter((proc) => proc.goneAt === undefined || proc.goneAt > call.returned!);
      const stopping = owned.some((proc) => proc.stops.some((stop) => stop.end === undefined || stop.end > call.returned!));
      if (call.outcome === 'completed' && (running.length > 0 || stopping)) {
        record.violations.push(`${name}: a ${call.kind} completed at ${call.returned} with Claude Code still running or a stop under way`);
      }
      const early = call.returned < call.at + call.bound;
      const held = ['hold', 'transport', 'silent'].includes(plan.restore) || plan.interrupt === 'hold';
      if (call.outcome === 'owed' && early && running.length === 0 && !stopping && !held) {
        record.violations.push(`${name}: a ${call.kind} returned owed at ${call.returned} with nothing owed`);
      }
      // Disposal stops again each group whose stop failed while its attempt runs: one that only failed once is gone before it returns.
      const once = (proc: CompositionRecord['procs'][number]) => (proc.role === 'late' ? 'fail1' : plan.stop) === 'fail1';
      if (call.kind === 'dispose' && call.outcome === 'owed' && early && running.some(once)) {
        record.violations.push(`${name}: a dispose returned owed at ${call.returned} without stopping again a group whose stop failed once`);
      }
    }
    const firstStop = record.procs.find((proc) => proc.role === 'session')?.stops[0]?.at;
    const restore = record.writes.find((write) => write.mode !== 'plan');
    if (plan.plan && (plan.turn !== 'running' || plan.interrupt === 'answer') && firstStop !== undefined
      && (restore === undefined || restore.at > firstStop)) {
      record.violations.push(`${name}: the session's process was stopped at ${firstStop} before its plan turn's restore was written`);
    }
    for (const proc of record.procs) {
      const confirmed = proc.stops.find((stop) => stop.ok === true);
      const again = confirmed && proc.stops.find((stop) => stop.at > confirmed.end!);
      if (again) record.violations.push(`${name}: a group confirmed ended at ${confirmed.end} was stopped again at ${again.at}`);
    }
    const resumed = record.procs.find((proc) => proc.role === 'resume');
    const earlier = record.procs.filter((proc) => proc.role === 'session' || proc.role === 'late');
    if (resumed && earlier.some((proc) => proc.exitAt === undefined || proc.exitAt > resumed.startedAt)) {
      record.violations.push(`${name}: a resume started Claude Code at ${resumed.startedAt} while an earlier one was still running`);
    }
    const session = record.procs.filter((proc) => proc.role === 'session' || proc.role === 'late');
    for (const settled of record.diagnostics.filter((entry) => entry.code === RECEIPT_AT_EXIT)) {
      if (session.some((proc) => proc.exitAt === undefined || proc.exitAt > settled.at)) {
        record.violations.push(`${name}: a restore's receipt was settled at ${settled.at}, before Claude Code's exit was observed`);
      }
    }
    if (record.interrupts > 1 || record.writes.filter((write) => write.mode !== 'plan').length > 1) {
      record.violations.push(`${name}: cleanup ran twice (${record.interrupts} interrupts, ${record.writes.length} writes)`);
    }
  };
}

test('the public close and dispose keep item 7 over generated harness behaviour, checked after every millisecond', { timeout: 900_000 }, async (t) => {
  let runs = 0;
  const violations: string[] = [];
  for (const plan of plans()) {
    const directory = await temporaryDirectory(t);
    t.mock.timers.reset();
    t.mock.restoreAll();
    const record = await runComposition(plan, directory, t.mock.timers,
      () => { t.mock.method(performance, 'now', () => Date.now()); }, check(plan, new WeakSet()));
    t.mock.timers.reset();
    t.mock.restoreAll();
    const disposed = record.calls.some((call) => call.kind === 'dispose');
    const wanted = disposed ? 'claude_code_instance_disposed' : 'claude_code_session_closed';
    if (record.refusal !== wanted) record.violations.push(`${JSON.stringify(plan)}: a later turn reported ${record.refusal}, not ${wanted}`);
    const exited = record.procs.filter((proc) => proc.role === 'session' || proc.role === 'late').every((proc) => proc.exitAt !== undefined);
    const restored = record.writes.some((write) => write.mode !== 'plan');
    if (plan.restore === 'silent' && restored && exited && !record.diagnostics.some((entry) => entry.code === RECEIPT_AT_EXIT)) {
      record.violations.push(`${JSON.stringify(plan)}: Claude Code exited and the restore it never reported was not settled`);
    }
    violations.push(...record.violations);
    runs += 1;
  }
  assert.deepEqual([...new Set(violations)].slice(0, 12), []);
  assert.equal(runs, [...plans()].length);
});
