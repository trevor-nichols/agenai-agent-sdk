// ------------------------------------------------------------------------------------------------
//                sessionOwner.ts - The one owner of a Codex session's close: its state, its deadline, what may still be written, and its reports - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { agentCleanupOwed, enterCleanupAttempt, type AgentCleanupAttemptSlot, type AgentCleanupOutcome } from '@agen-ai/agent-runtime';

import { createCodexCallWaiters, waitForCodexCaller, type CodexCallWaiters } from '../client/joinedCall.js';

export type CodexCloseState = 'open' | 'closing' | 'closed';
/**
 * A close's reports: a setting it could not return, or one whose restore Codex had not yet answered at the deadline
 * (`unconfirmed`), whose answer reports again once it arrives (`restored`, or `not_restored`); and a selection no
 * request carried.
 */
export type CodexCloseReport = 'codex_settings_not_restored' | 'codex_settings_not_applied' | 'codex_settings_restore_unconfirmed'
  | 'codex_settings_restored';

/** What a close may still write to a process it took over: the handshake and the resume that binds the thread. */
const OPENING_METHODS = new Set([
  'initialize', 'initialized', 'config/read', 'modelProvider/list', 'account/read', 'account/login/start', 'thread/resume',
]);
/** A verified reopen must compare the complete menu before even a routing-only resume. */
const VERIFICATION_READS = new Set(['model/list', 'permissionProfile/list']);
/** A resume first sent while closing carries the thread's identity and its routing, and no setting. */
const RESUME_ROUTING = new Set(['threadId', 'cwd']);
const CLOSED = 'Codex provider session is closed.';

export interface CodexSessionOwner {
  readonly state: () => CodexCloseState;
  /** Ends application publication as soon as close takes ownership of the session. */
  readonly stopped: AbortSignal;
  /** Every close call's caller, first or later: with the instance's disposal, the owners of close's own writes. */
  readonly waiters: CodexCallWaiters<'close'>;
  /** While closing, aborts at the close's one deadline. */
  readonly deadline: () => AbortSignal | undefined;
  /**
   * Enters closing once, synchronously: the deadline and the attempt exist before `settle` runs, so a close re-entered
   * from anything `settle` calls joins this one. `cleanup` runs after; a cleanup that fails is retried by the next
   * close, the session still closing, so no ordinary work is admitted again. Each call returns by a deadline of its
   * own, whatever any step waits on, with nothing once the settle and cleanup completed, or what is still owed: the
   * settle or cleanup still under way, a process's shutdown in its grace, goes on, owned and observed, and the next
   * call joins it again, or retries it once it failed.
   */
  readonly close: (budgetMs: number, settle: (deadline: AbortSignal) => Promise<void>, cleanup: () => Promise<void>, callerSignal?: AbortSignal) => Promise<AgentCleanupOutcome>;
  /** Work the close owes beyond its settle and cleanup, such as a receipt still open, reported as owed until discharged. */
  readonly owe: (work: string) => () => void;
  /** Settles once the close's settle and cleanup have both ended, however they ended; never before a close began. */
  readonly finished: () => Promise<void>;
  /** Where the session's reports go; each reason is reported once per session. */
  readonly reportThrough: (report: (reason: CodexCloseReport) => void) => void;
  readonly report: (reason: CodexCloseReport) => void;
  /** The close takes over the opening in flight, to restore through it. */
  readonly adoptOpening: () => void;
  readonly openingAdopted: () => boolean;
  /**
   * The gate every session client consults at the last synchronous boundary before a request or notification leaves.
   * Open, everything passes. Closing, only the close's own requests (`beforeSeal`), an interrupt, and the opening steps
   * of a process the close took over pass, its resume with no setting; past the deadline, no setting write passes.
   */
  readonly admit: (method: string, params: unknown, options?: { readonly beforeSeal?: boolean }) => void;
  /** Whether the application's answer to a Codex request may still be written: not once the close began. */
  readonly admitsReply: () => boolean;
}

export function createCodexSessionOwner(verified = false): CodexSessionOwner {
  let state: CodexCloseState = 'open';
  const stop = new AbortController();
  let deadline: AbortSignal | undefined;
  const waiters = createCodexCallWaiters('close', 'cleanup');
  const slot: AgentCleanupAttemptSlot = { current: null };
  let phase: 'settle' | 'cleanup' = 'settle';
  const owing = new Set<{ readonly work: string }>();
  let settled: Promise<void> | undefined;
  let cleanup: (() => Promise<void>) | undefined;
  let finishing: Promise<void> | undefined;
  let adopted = false;
  let reporter: ((reason: CodexCloseReport) => void) | undefined;
  const reported = new Set<CodexCloseReport>();

  const owedNow = (): AgentCleanupOutcome => agentCleanupOwed([
    phase === 'settle' ? 'codex session close: settings restore' : 'codex session close: process and session home cleanup',
    ...[...owing].map(({ work }) => work),
  ]);

  return Object.freeze<CodexSessionOwner>({
    state: () => state,
    stopped: stop.signal,
    deadline: () => deadline,
    waiters,
    close(budgetMs, settle, release, callerSignal) {
      if (state === 'closed') return Promise.resolve(undefined);
      // The runtime's one step does every close's timing: a close called again joins the attempt under way, or retries
      // a failed cleanup, each within a deadline of its own; at it the call returns what is still owed.
      const leave = waiters.join(callerSignal);
      const returned = enterCleanupAttempt(slot, {
        deadlineMs: budgetMs,
        expired: owedNow,
        // The settle, then the cleanup; a failed cleanup leaves the session closing, and the next close retries it.
        run: () => {
          const current = settled!.then(() => {
            phase = 'cleanup';
            return cleanup!();
          }).then(() => {
            state = 'closed';
            return undefined;
          });
          return current;
        },
        // Only the first close settles, under its own deadline, once its attempt exists: a close the settle reenters joins it.
        begin: (signal) => {
          if (state !== 'open') return;
          state = 'closing';
          deadline = signal;
          cleanup = release;
          const { promise, resolve } = Promise.withResolvers<void>();
          settled = promise;
          stop.abort(new DOMException('The provider session was closed.', 'AbortError'));
          try {
            void settle(signal).catch(() => undefined).finally(resolve);
          } catch {
            resolve();
          }
        },
      });
      // The attempt is published as the call enters: what waits for this close follows it from now.
      if (slot.current) finishing = slot.current.then(() => undefined, () => undefined);
      return waitForCodexCaller(returned, callerSignal, owedNow, leave);
    },
    owe(work) {
      const entry = { work };
      owing.add(entry);
      return () => { owing.delete(entry); };
    },
    finished: () => finishing ?? Promise.resolve(),
    reportThrough(report) {
      reporter = report;
    },
    report(reason) {
      if (reported.has(reason)) return;
      reported.add(reason);
      reporter?.(reason);
    },
    adoptOpening() {
      adopted = true;
    },
    openingAdopted: () => adopted,
    admit(method, params, options = {}) {
      if (state === 'open') return;
      if (method === 'turn/interrupt') return;
      if (options.beforeSeal === true) {
        if (method === 'thread/settings/update' && deadline?.aborted) throw new Error(CLOSED);
        return;
      }
      if (adopted && (OPENING_METHODS.has(method) || verified && VERIFICATION_READS.has(method))) {
        const keys = params !== null && typeof params === 'object' ? Object.keys(params) : [];
        if (method !== 'thread/resume' || keys.every((key) => RESUME_ROUTING.has(key))) return;
      }
      throw new Error(CLOSED);
    },
    admitsReply: () => state === 'open',
  });
}
