// ------------------------------------------------------------------------------------------------
//                processInputs.ts - One Claude Code process's inputs, classified on demand - Dependencies: configuredCredentials
// ------------------------------------------------------------------------------------------------
// What one Claude Code process (a session, a native read) knows of its configuration: its file record (fileAccess.ts), which the
// read before Claude starts and every report pass fill, and the replies each of its report reads has taken (reportLearning.ts), every
// read's kept beside the others'. `classify()` runs the one reader over all of it, each read's replies with the record, replaying it
// with no I/O, and teaches the guard what it decides; a run with no I/O ends before any other event is handled. Every release of the process's held stderr calls it first (diagnostics.ts), from spawn
// on, whether or not a report reader has started; so does each arrival the report reader hears.

import type { ClaudeCodeConfigurationReport } from './configurationReport.js';
import { claudeCodeReportedCredentials, type ClaudeCodeConfigurationContext } from './configuredCredentials.js';
import type { ClaudeCodeLearnedValue } from './credentialVariables.js';
import { claudeCodeFileRecord, type ClaudeCodeFileRecord } from './fileAccess.js';

export { ClaudeCodeSecureStores } from './configurationReads.js';

/** The replies one report read has taken, and the key equal reply sets share. */
type Replies = { report: ClaudeCodeConfigurationReport; settled: boolean; key: string };
const NONE = JSON.stringify([{}, false]);

/** What waits, for the process: values an input not yet read decides, and server fields only a definition supplies. */
export type ClaudeCodeReplyState = Readonly<{ pending: boolean; lookup: boolean }>;

/** What the reader reads one process's configuration with (its record apart). */
export type ClaudeCodeReportContext = Omit<ClaudeCodeConfigurationContext, 'onUnreadable' | 'locked'>;

export interface ClaudeCodeProcessInputs {
  readonly record: ClaudeCodeFileRecord;
  readonly context: ClaudeCodeReportContext;
  /**
   * A report read of the process begins: its replies are kept beside every earlier read's. Each call of what it returns gives the
   * replies that read has taken so far, and whether the settings reply is one of them.
   */
  readonly begin: () => (report: ClaudeCodeConfigurationReport, settingsSettled: boolean) => void;
  /** Who hears what waits for the latest report read after each classification (that read), until it says otherwise. */
  readonly watch: (observer: ((state: ClaudeCodeReplyState) => void) | undefined) => void;
  /** Runs the reader over every input so far, with no I/O, teaching the guard what it decides; resolves with what still waits. */
  readonly classify: () => Promise<ClaudeCodeReplyState>;
  /**
   * Whether the last classification that ended covered every input as it is now: the record's results, every read's replies, the instance's
   * shared secure storage (its revision) and the plugins Claude's init names. Time only ever withdraws a value (an expired cached
   * response), never adds one, so it needs no account.
   */
  readonly current: () => boolean;
}

/** `context` is read as each classification starts (a session's plugins are Claude's init's, once it has answered). */
export function createClaudeCodeProcessInputs(context: ClaudeCodeReportContext, learn: (values: readonly ClaudeCodeLearnedValue[]) => void,
  record: ClaudeCodeFileRecord = claudeCodeFileRecord()): ClaudeCodeProcessInputs {
  /** Each read's replies, one per distinct reply set (equal ones pair alike), and the latest read's, whose waits the observer hears. */
  let reports: Replies[] = [];
  let latest: Replies = { report: {}, settled: false, key: NONE };
  const keep = (replies: Replies) => {
    reports = [...reports.filter((each) => each.key !== replies.key), replies];
    taken += 1;
  };
  let taken = 0;
  let started = 0;
  let covered: string | undefined;
  let observer: ((state: ClaudeCodeReplyState) => void) | undefined;
  const inputs = () => `${record.size()}:${taken}:${context.stores?.revision ?? 0}:${JSON.stringify([...context.plugins ?? []])}`;
  return Object.freeze({
    record,
    context,
    begin: () => {
      const replies: Replies = { report: {}, settled: false, key: NONE };
      latest = replies;
      keep(replies);
      return (report: ClaudeCodeConfigurationReport, settled: boolean) => {
        Object.assign(replies, { report, settled, key: JSON.stringify([report, settled]) });
        keep(replies);
      };
    },
    watch: (next: typeof observer) => { observer = next; },
    classify: () => {
      const run = ++started;
      const seen = inputs();
      const state = { pending: false, lookup: false };
      // Until the reader has run over what has arrived, everything waits.
      observer?.({ pending: true, lookup: true });
      const waits = latest.key;
      const sets = reports.some((each) => each.key === waits) ? reports : [...reports, latest];
      return Promise.all(sets.map(({ report, settled, key }) => record.replay(() => claudeCodeReportedCredentials(report, { ...context,
        ...(settled ? {} : { settingsPending: true as const }), onUntraced: undefined, onDiverged: undefined, onFieldsHidden: undefined,
        onWaiting: (kind) => {
          if (key !== waits) return;
          if (kind === 'fields') state.lookup = true; else state.pending = true;
        } })))).then((runs) => {
        // Each read's replies with each version of the files read, judged on its own: what any of them protects is kept, and whatever
        // any of the latest read's waits for waits.
        learn(runs.flat(2));
        if (run === started) {
          covered = seen;
          observer?.(state);
        }
        return state;
      });
    },
    current: () => covered === inputs(),
  });
}
