// ------------------------------------------------------------------------------------------------
//                sessionClose.ts - What a session's close does, in order, and what its deadline decides (item 7) - Dependencies: sessionOwner, closeReach
// ------------------------------------------------------------------------------------------------

import { createOpenCodeCloseReach } from './closeReach.js';
import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';
import type { OpenCodeWriteOwner } from './joinedCalls.js';
import type { OpenCodeMaterializationRuntime } from './materializationRuntime.js';
import type { OpenCodeCloseWork, OpenCodeReservation, OpenCodeSessionOwner } from './sessionOwner.js';
import { openCodeContentFreeFailure } from './instanceBoundary.js';
import { OPENCODE_SETTING_UNCONFIRMED, OPENCODE_VARIANT_NOT_SENT, openCodeSettingNoticeCode } from './settingReports.js';
import { OPENCODE_SETTINGS_NOT_RESTORED, OPENCODE_SETTINGS_RESTORED_LATE, type OpenCodeCloseOutcome, type OpenCodeSessionSettings } from './sessionSettings.js';
import { interruptOpenCodeTurn } from './steering.js';
import { OpenCodeTeardownError } from './teardown.js';
import type { OpenCodeActiveTurn } from './turnRunner.js';

/**
 * Codes a close's put-back reports once whatever reports them: its being unconfirmed at a deadline, and each outcome,
 * a value close could not put back (OpenCode's own default unknown, what it found unreadable) included.
 */
const ONCE = new Set([OPENCODE_SETTING_UNCONFIRMED.code, OPENCODE_SETTINGS_NOT_RESTORED, OPENCODE_SETTINGS_RESTORED_LATE,
  openCodeSettingNoticeCode({ kind: 'unrestored', setting: 'agent' }), openCodeSettingNoticeCode({ kind: 'unreadable', setting: 'agent' })]);

/**
 * What one close's put-back reports: the settings job's own reports; unconfirmed, once, at a close deadline the restore
 * outlived; then its outcome once, from what OpenCode holds once it answered: back late only when OpenCode's report
 * shows the values back or the session holds nothing of the provider's; not restored when it refused, did not report
 * the values back, or was never reached; and for a value OpenCode still holds that close could not put back, that
 * value's notice alone.
 *
 * Past that deadline, the outcome is the one late report of what the put-back's writes settled (09:45): told as the job
 * ends, in place of the late report each write `writes` owns would make. A write's own report stands in for an exit,
 * and when close has nothing more to tell; neither is made for a settlement another owner received, or that close's
 * outcome already carried for its departed callers (12:15, 09:37).
 */
export function createOpenCodeRestoreReports(report: (reasonCode: string) => void) {
  const told = new Set<string>();
  let [late, ended, exited, arrived] = [false, false, false, 0];
  const outcomes: string[] = [];
  const calls: (() => void)[] = [];
  const tell = (reasonCode: string) => {
    if (ONCE.has(reasonCode) && told.has(reasonCode)) return;
    told.add(reasonCode);
    report(reasonCode);
  };
  const note = (reasonCode: string) => { if (late && !ended) outcomes.push(reasonCode); else tell(reasonCode); };
  const end = () => {
    if (ended) return;
    ended = true;
    const codes = outcomes.splice(0);
    const owed = calls.splice(0);
    // An exit's own report stood in; with no write owed a report, each late settlement was received or carried already.
    if (exited || (arrived > 0 && owed.length === 0)) {
      for (const call of owed) call();
      return;
    }
    if (arrived === 0 || codes.some((code) => !(ONCE.has(code) && told.has(code)))) for (const code of codes) tell(code);
    else for (const call of owed) call();
  };
  return Object.freeze({
    tell: note,
    expired() {
      late = true;
      tell(OPENCODE_SETTING_UNCONFIRMED.code);
    },
    // Back late: OpenCode's report shows what close found, or the session holds nothing of the provider's any more.
    settled(outcome: OpenCodeCloseOutcome) {
      if (late && (outcome === 'reported' || outcome === 'unchanged')) note(OPENCODE_SETTINGS_RESTORED_LATE);
      end();
    },
    failed() {
      note(OPENCODE_SETTINGS_NOT_RESTORED);
      end();
    },
    /** `owner` for the put-back's writes: past the deadline, close's outcome reports what they settled, an exit excepted. */
    writes: (owner: OpenCodeWriteOwner): OpenCodeWriteOwner => Object.freeze({
      waitState: () => owner.waitState(),
      waits: () => owner.waits(),
      onJoin: (listener: () => void) => owner.onJoin(listener),
      ...(owner.closeOutcome ? { closeOutcome: () => owner.closeOutcome!() } : {}),
      ...(owner.observed ? { observed: () => owner.observed!() } : {}),
      observe(settled: Promise<unknown>, call: () => void) {
        let exit = false;
        void settled.then((how) => {
          exit = how === undefined;
          if (late && !ended) arrived += 1;
        });
        owner.observe(settled, () => {
          if (!late || ended || exit) {
            exited ||= late && !ended && exit;
            call();
          } else calls.push(call);
        });
      },
    }),
  });
}

/**
 * Close's work, started once by the session owner after admission ended (unsent work revoked). In order: the settings
 * job queues at once, behind every write already asked for; the turn OpenCode has not accepted and the operation in
 * flight are stopped; the operation ends through its own teardown (OpenCode may still run a compaction, which reads the
 * session's settings); every request already sent is answered (a prompt's entry, a write, an application's answer);
 * OpenCode's requests are refused; the turn OpenCode runs is interrupted and settled, or its connection stopped; only
 * then do the provider's values go back, OpenCode reached again for every request that finds it gone; then the
 * runtime is disposed. No step bounds its own wait: close returns at its deadline whatever a step waits on, and the
 * deadline decides only what a step still starts (a write, a reach). What the deadline cut short is reported once, and
 * the put-back's outcome once, whenever OpenCode answers (`createOpenCodeRestoreReports`).
 */
export function createOpenCodeSessionClose(input: Readonly<{
  owner: OpenCodeSessionOwner;
  runtime: OpenCodeMaterializationRuntime;
  settings: OpenCodeSessionSettings;
  turns: { readonly active: OpenCodeActiveTurn | null };
  nativeSessionId: string;
  effective: () => OpenCodeEffectiveSettings | undefined;
  /** The turn reserved (its prompt perhaps unsent) and the operation in flight, as close begins. */
  turn: () => OpenCodeReservation | undefined;
  operation: () => OpenCodeReservation | undefined;
  warn?: (reasonCode: string) => void;
}>) {
  const { owner, runtime } = input;
  /** "Not restored" is told once a session, whichever close work found it. */
  let reported = false;
  return (reason: unknown): OpenCodeCloseWork => {
    const deadline = () => owner.deadline()!;
    let [restoring, disposing] = [true, true];
    // Reported whenever it is known, past close's deadline too: a restore's receipt still settles from OpenCode's answer.
    const reports = createOpenCodeRestoreReports((reasonCode) => {
      if (reasonCode === OPENCODE_SETTINGS_NOT_RESTORED && reported) return;
      if (reasonCode === OPENCODE_SETTINGS_NOT_RESTORED) reported = true;
      input.warn?.(reasonCode);
    });
    const active = input.turns.active;
    const turn = input.turn();
    const operation = input.operation();
    const reach = createOpenCodeCloseReach({ runtime, nativeSessionId: input.nativeSessionId, deadline });
    // The turn's interrupt, or its connection's teardown, done again on its server reached again (`reach.again`).
    const quiet = () => reach.again(async () => {
      if (!active?.promptSubmitted) return;
      const admit = () => deadline().throwIfAborted();
      if (active.promptAccepted && (await interruptOpenCodeTurn(active, input.nativeSessionId, { admit, owner: runtime.cleanupWrites, cleanup: true })
        .catch(() => undefined))?.kind === 'settled') return;
      await runtime.stopCurrent(active.materialization.revision, deadline(), runtime.cleanupWrites);
    });
    const settled = (async () => {
      if (operation) await operation.released;
      await owner.settleReceipts();
    })();
    let quieted: Promise<void> | undefined;
    // A variant close's put-back left out is no write settlement: told once, however the put-back ends, past the deadline too.
    const omissions = input.settings.omissions();
    const omitted = () => { if (omissions.take().length > 0) input.warn?.(OPENCODE_VARIANT_NOT_SENT); };
    const job: Promise<OpenCodeCloseOutcome> = input.settings.close({
      omitted: omissions.sink,
      owner: reports.writes(runtime.cleanupWrites),
      async client() {
        await (quieted ??= settled.then(quiet));
        const materialization = await reach.reach();
        // Its server stays until the job ends, OpenCode's answer and its report after it, or until its exit is observed:
        // its event stream lost, or a read past its timeout, the connection stays for what OpenCode has yet to answer.
        const gone = Promise.withResolvers<void>();
        materialization.keep(Promise.race([job, gone.promise]));
        return reach.client(materialization, owner.gated('close', materialization.client), gone.resolve);
      },
      gone: reach.gone, effective: () => reach.effective() ?? input.effective(), report: reports.tell,
    });
    const restored = job.then((outcome) => { reports.settled(outcome); omitted(); }, () => { reports.failed(); omitted(); })
      .finally(() => { restoring = false; });
    if (!active?.promptAccepted) owner.stop(turn, reason);
    owner.stop(operation, reason);
    const done = (async () => {
      try {
        // A refusal its server's loss left unsent is sent again by the teardown's reconciliation, which `again` repeats.
        await input.turns.active?.requests.refuseAll(runtime.cleanupWrites);
        await restored;
        await settled;
        await reach.again(() => runtime.dispose(deadline(), runtime.cleanupWrites));
        // A write OpenCode has yet to settle stays close's: a spawned server's exit settles it, an attached one's may not.
        await runtime.owed().settled;
      } finally {
        disposing = false;
        owner.stop(turn, reason);
      }
    })();
    return {
      done,
      expired() {
        // A restore still unanswered at the deadline is unconfirmed, never lost: its receipt settles from OpenCode's answer.
        if (restoring && input.settings.holdsChanges()) reports.expired();
        // Cleanup not yet complete is owed, so close fails, to be retried: an attached server's teardown may have left work
        // of the provider's in OpenCode, and a spawned server's stop goes on, the instance's to wait for.
        if (disposing) throw openCodeContentFreeFailure(new OpenCodeTeardownError('opencode_close_deadline_exceeded'));
      },
    };
  };
}
