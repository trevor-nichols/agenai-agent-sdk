// ------------------------------------------------------------------------------------------------
//                sessionModelSchedule.ts - The session model's schedules and what one run observed - Dependencies: sessionModelCodex
// ------------------------------------------------------------------------------------------------

import type { Answer, Interrupt, NativeThread, WorldEvent } from './sessionModelCodex.js';

/** The close's one deadline in every schedule. */
export const MODEL_DEADLINE_MS = 400;

/** What the session did before the action: nothing, a selection no request carried yet, a change Codex took, and so on. */
export type Prelude = 'none' | 'selected' | 'moved' | 'sandbox' | 'sandbox-only' | 'discarded';
export type Action = 'none' | 'turn' | 'plan' | 'compaction';
/**
 * The frame whose answer Codex holds when the close begins, the running native turn, `stopping`: the old process,
 * asked to stop for a reopen, ignores it and SIGTERM, or `restore`: the close's own restore write, answered as the
 * schedule says once it arrives.
 */
export type Cut = 'none' | 'initialize' | 'config/read' | 'thread/resume' | 'turn/start' | 'running' | 'plan-return' | 'thread/compact/start' | 'stopping'
  | 'restore';

export interface Schedule {
  readonly prelude: Prelude;
  readonly action: Action;
  readonly cut: Cut;
  /** What Codex does with the held frame once the close began. */
  readonly answer: Answer;
  readonly interrupt: Interrupt;
  /** Every answer after the close begins comes most of a deadline late. */
  readonly slow: boolean;
  /** A diagnostic observer closes the session again, and the test calls close twice. */
  readonly again: boolean;
  /** The close begins as Codex receives the held frame, before the session takes its next step; else once it waits. */
  readonly atReceipt: boolean;
  /** How a compaction's application output observer takes its first event: it reads on, rejects, or pauses until the close. */
  readonly observer: 'reads' | 'rejects' | 'pauses';
  /** The held plan return's answer comes after its own timeout, inside the close's deadline; the held restore's, past its
   *  request timeout, which is the close's deadline. */
  readonly late: boolean;
  /** At the close, the session's process ignores the end of its input and SIGTERM: only SIGKILL ends it. */
  readonly stubborn: boolean;
  /**
   * The instance's disposal: none, begun in the close's own turn, or begun before the close while an environment read's
   * process that ignores its shutdown keeps it under way, so the close begins inside it.
   */
  readonly disposal: 'none' | 'with-close' | 'independent';
  /** The first process's session home release waits until the run is observed: a reopen waits for its exit alone. */
  readonly heldRelease: boolean;
  /** The first process's session home release fails once: owed work, which never ends the disposal's admission. */
  readonly failedRelease: boolean;
  /** Each session process exits a while after its input ends: every stop returns its signal before the exit. */
  readonly slowExit: boolean;
  /**
   * The first read of Codex's output inside each public cleanup call, the close and the instance's dispose, is a
   * synchronous step that takes `SLOW_STEP_MS` of the fake clock: each call's deadline counts from its entry all the same.
   */
  readonly slowStep: boolean;
  /** The application's diagnostic observer throws on every report. */
  readonly reporterThrows: boolean;
}

export const SLOW_STEP_MS = 75;

/** What a public close or dispose returned: complete, owed work (its entries), a failure, or nothing within the run. */
export type ModelOutcome =
  | Readonly<{ kind: 'complete' }>
  | Readonly<{ kind: 'owed'; entries: readonly string[] }>
  | Readonly<{ kind: 'failed'; message: string }>
  | Readonly<{ kind: 'pending' }>;

export interface Observation {
  readonly schedule: Schedule;
  readonly log: readonly WorldEvent[];
  /** The first event at or after the close began. */
  readonly cutSeq: number;
  readonly closedAt: number;
  readonly resolvedAt: number | undefined;
  /** What the close returned, and the first event after it returned. */
  readonly closeOutcome: ModelOutcome;
  readonly closeReturnedSeq: number;
  readonly threadAtClose: NativeThread;
  readonly finalThread: NativeThread;
  readonly startedTurns: ReadonlySet<string>;
  readonly reports: Readonly<{ notRestored: number; notApplied: number }>;
  readonly selections: readonly (readonly [string, string])[];
  /** The warning codes the action's turn published. */
  readonly warnings: readonly string[];
  /** Each process once the run settled: how it ended, and the signals the provider sent it. */
  readonly processes: readonly Readonly<{ killed: boolean; exited: boolean; signals: readonly NodeJS.Signals[] }>[];
  readonly actionSettled: boolean;
  readonly cutReached: boolean;
  /** The environment read's process an `independent` disposal waits on, which is no process of the session; else 0. */
  readonly environmentGeneration: number;
  /**
   * Every close after the first, each checked as the first is: the caller's own second close, and one an observer of a
   * diagnostic makes. When each was called and returned, under the run's fake clock, what it returned and the first
   * event after.
   */
  readonly repeats: readonly Readonly<{ by: 'caller' | 'observer'; calledAt: number; returnedAt: number | undefined; outcome: ModelOutcome; returnedSeq: number }>[];
  /**
   * How long the instance's `dispose` took to return, the deadline it returns by, what it returned and the first event
   * after; none without a disposal.
   */
  readonly disposal: Readonly<{ returnedIn: number | undefined; deadline: number; outcome: ModelOutcome; returnedSeq: number }> | undefined;
}

export const describeSchedule = (schedule: Schedule) => [schedule.prelude, schedule.action, schedule.cut,
  schedule.cut === 'running' ? `interrupt ${schedule.interrupt}` : schedule.answer, ...(schedule.atReceipt ? ['at receipt'] : []),
  ...(schedule.slow ? ['slow'] : []), ...(schedule.again ? ['again'] : []), ...(schedule.late ? ['late'] : []), ...(schedule.stubborn ? ['stubborn'] : []),
  ...(schedule.observer === 'reads' ? [] : [`observer ${schedule.observer}`]),
  ...(schedule.disposal === 'none' ? [] : [`disposal ${schedule.disposal}`]), ...(schedule.heldRelease ? ['held release'] : []),
  ...(schedule.failedRelease ? ['failed release'] : []), ...(schedule.slowExit ? ['slow exit'] : []), ...(schedule.slowStep ? ['slow step'] : []),
  ...(schedule.reporterThrows ? ['reporter throws'] : [])].join(' · ');

/** A public call's settlement, as the model records it. */
export function outcomeOf(settled: { status: 'fulfilled'; value: unknown } | { status: 'rejected'; reason: unknown }): ModelOutcome {
  if (settled.status === 'rejected') return { kind: 'failed', message: settled.reason instanceof Error ? settled.reason.message : String(settled.reason) };
  const value = settled.value as { kind?: string; owed?: readonly string[] } | undefined;
  return value === undefined ? { kind: 'complete' } : { kind: 'owed', entries: [...value.owed ?? []] };
}
