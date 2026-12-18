// ------------------------------------------------------------------------------------------------
//                processInputs.ts - One Claude Code process's inputs, classified on demand - Dependencies: configuredCredentials
// ------------------------------------------------------------------------------------------------
// What one Claude Code process (a session, a native read) knows of its configuration: its file record (fileAccess.ts), which the
// read before Claude starts and every report pass fill, and the replies each of its report reads has taken (reportLearning.ts), every
// read's kept beside the others'. `classify()` runs the one reader over all of it, each read's replies with the record, replaying it
// with no I/O, and teaches the guard what it decides; a run with no I/O ends before any other event is handled. Every release of the process's held stderr calls it first (diagnostics.ts), from spawn
// on, whether or not a report reader has started; so does each arrival the report reader hears.

import { claudeCodeObservedSettings, claudeCodeSettingsKey, type ClaudeCodeSettingsObservation } from './configurationFiles.js';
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
export type ClaudeCodeReportContext = Omit<ClaudeCodeConfigurationContext, 'onUnreadable' | 'locked' | 'trackPolicy'>;

/**
 * Each report owns its observed files, including removals. While its caller still waits, earlier
 * reads can fill gaps for a deadline, even when they finish out of order. A later read can never
 * supply policy to an older report. Masking independently retains every distinct credential spelling.
 */
function settingsHistory() {
  type Order = { read: number; pass: number };
  // Each current member maps to its last confirmed absence. First sight alone says nothing about older listings.
  type Result = Order & { file: ClaudeCodeSettingsObservation; members?: ReadonlyMap<string, Order | undefined> };
  const latest = new Map<string, Result>();
  const waiting = new Map<number, Map<string, Result>>();
  let sequence = 0;
  return (wait?: AbortSignal) => {
    const read = ++sequence;
    const view = new Map(latest);
    if (wait && !wait.aborted) {
      waiting.set(read, view);
      wait.addEventListener('abort', () => waiting.delete(read), { once: true });
    }
    let passes = 0;
    return {
      files(fallback: boolean) {
        const sources = [...view.values()].filter((result) => fallback || result.read === read);
        return claudeCodeObservedSettings(sources.map(({ file }) => file), fallback);
      },
      pass(changed?: () => void) {
        const pass = ++passes;
        const order = { read, pass };
        const newer = (other: Order) => other.read > read || (other.read === read && other.pass > pass);
        return (file: ClaudeCodeSettingsObservation) => {
          const key = claudeCodeSettingsKey(file);
          const remember = (snapshot: Map<string, Result>) => {
            const known = snapshot.get(key);
            if ('names' in file) {
              // An absence ends the old file's lifetime, even when the listing arrives after
              // its replacement. Keep any newer listing and results, and reject late old replies.
              for (const [id, prior] of snapshot) {
                if ('name' in prior.file && !file.names.has(prior.file.name) && !newer(prior)) snapshot.delete(id);
              }
              if (known?.members && newer(known)) {
                const members = new Map(known.members);
                for (const [name, absent] of members) {
                  if (!file.names.has(name) && (!absent || !newer(absent))) members.set(name, order);
                }
                snapshot.set(key, { ...known, members });
              } else {
                const members = new Map<string, Order | undefined>();
                for (const name of file.names) {
                  const missing = known?.members && !known.members.has(name);
                  members.set(name, missing ? { read: known.read, pass: known.pass } : known?.members?.get(name));
                }
                snapshot.set(key, { ...order, file, members });
              }
              return;
            }
            if (known && newer(known)) return;
            if ('name' in file) {
              const members = snapshot.get('drop-ins')?.members;
              const absent = members?.get(file.name);
              if (!members?.has(file.name) || (absent && newer(absent))) return;
            }
            snapshot.set(key, { ...order, file });
          };
          remember(view);
          remember(latest);
          for (const [other, snapshot] of waiting) if (read < other) remember(snapshot);
          // Before the deadline, only the last member can complete the machine policy.
          if (!('name' in file) || file.last || wait?.reason === 'unfinished') changed?.();
        };
      },
    };
  };
}

export interface ClaudeCodeProcessInputs {
  readonly settingsRead: ReturnType<typeof settingsHistory>;
  /** Collect policy while opening, but spend the shared wait on it only after requesting native credentials. */
  readonly startupSettings: (unreadable: () => void) => Required<Pick<ClaudeCodeConfigurationContext, 'onSettingsFile' | 'onUnreadable' | 'trackPolicy'>>;
  readonly takeStartupPolicy: () => Promise<boolean> | undefined;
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
  const settingsRead = settingsHistory();
  let startupPolicy: Promise<boolean> | undefined;
  const inputs = () => `${record.size()}:${taken}:${context.stores?.revision ?? 0}:${JSON.stringify([...context.plugins ?? []])}`;
  return Object.freeze({
    record,
    context,
    settingsRead,
    startupSettings(unreadable: () => void) {
      return {
        onSettingsFile: settingsRead().pass(),
        onUnreadable: unreadable,
        trackPolicy(policy: Promise<boolean>) {
          // A failed launch may never reach its report. Observe rejection immediately either way.
          startupPolicy = policy.catch(() => false);
        },
      };
    },
    takeStartupPolicy() {
      const pending = startupPolicy;
      startupPolicy = undefined;
      return pending;
    },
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
