// ------------------------------------------------------------------------------------------------
//                settingController.ts - One Codex setting of a session: found, intent, Codex's answers and its write queue - Dependencies: configurationCatalog
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { CODEX_DEFAULT_OPTION_ID } from '../configurationCatalog.js';
import type { CodexConfigurationKey } from '../effectiveSettings.js';
import type { CodexJsonValue } from '../protocol.js';

/** `accepted`: Codex acknowledged the request; `refused`: Codex rejected it or it was never written; `lost`: written, receipt unknown. */
/** Codex's answer to a request, or `unsent` for a request that never went to Codex, which changed nothing. */
export type CodexSettingsOutcome = 'accepted' | 'refused' | 'lost' | 'unsent';

/** The requests a setting travels on: an opening (`thread/start`, `resume`, `fork`), `turn/start`, `thread/settings/update`. */
export type CodexSettingRoute = 'opening' | 'turn' | 'update';

export interface CodexSettingWrite {
  readonly key: CodexConfigurationKey;
  readonly value: CodexJsonValue;
  /** A member's choice, Codex's own value returning the setting to Codex default, or the value the thread was found with. */
  readonly purpose: 'choice' | 'restore' | 'found';
}

/** What the thread holds, as Codex's answers tell it. */
export interface CodexThreadValue {
  readonly key?: CodexConfigurationKey;
  readonly value?: CodexJsonValue;
  /** This session wrote it, a choice or a restore; otherwise it is the value Codex reported. */
  readonly session: boolean;
  /** The session wrote Codex's own value, returning the setting to Codex default. */
  readonly restored: boolean;
  /** Codex answered the request that wrote it; a lost write leaves the thread holding it or the value before. */
  readonly certain: boolean;
}

/** The value the thread had when the session first had it. */
export interface CodexFoundValue {
  readonly value?: CodexJsonValue;
  /** False when the session's own resume carried a value, hiding the one Codex had before. */
  readonly own: boolean;
  /** Codex reported the thread has no effort of its own (`null`), so it ran its model's default effort. */
  readonly none?: true;
}

// ------------------------------------------------------------------------------------------------
//                Write Queue
// ------------------------------------------------------------------------------------------------

/**
 * Every write of one setting in order: a request computes its value only once the setting's previous write has
 * Codex's answer, so no two requests decide the setting from the same, unsettled, knowledge.
 */
export function createCodexWriteQueue() {
  let last: Promise<void> = Promise.resolve();
  return Object.freeze({
    /** Resolves once every write already begun has its answer. */
    idle(signal?: AbortSignal): Promise<void> {
      if (!signal) return last;
      signal.throwIfAborted();
      return new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        void last.then(() => { signal.removeEventListener('abort', abort); resolve(); });
      });
    },
    /** A write begun now; `done` records that Codex answered it, however. */
    begin(): () => void {
      let done!: () => void;
      last = new Promise<void>((resolve) => { done = resolve; });
      return done;
    },
  });
}

export type CodexWriteQueue = ReturnType<typeof createCodexWriteQueue>;

// ------------------------------------------------------------------------------------------------
//                Selection
// ------------------------------------------------------------------------------------------------

/** The member's intent for one setting, and a selection Codex has not yet accepted. */
export function createCodexSelection() {
  let intent = CODEX_DEFAULT_OPTION_ID;
  let pending: string | undefined;
  /** The selection an unanswered request carries, which may yet become intent. */
  let carrying: string | undefined;
  /** The pending selection went out with a request whose answer was lost, so Codex may hold it. */
  let lost = false;
  /** The close began: a waiting selection rides on no later request. */
  let abandoned = false;
  const waiting = () => abandoned ? undefined : pending;
  return Object.freeze({
    intent: () => intent,
    pending: waiting,
    /** What the member sees: a selection awaiting Codex, else the intent. */
    current: () => waiting() ?? intent,
    /** A selection other than the intent, waiting for a request to carry it, which no request that went to Codex has carried. */
    unsent: () => pending !== undefined && pending !== intent && carrying === undefined && !lost,
    select(optionId: string) {
      const next = optionId === intent && carrying === undefined ? undefined : optionId;
      if (next !== pending) lost = false;
      pending = next;
    },
    carry(carried: string) {
      carrying = carried;
    },
    /** Once the close begins: a selection no request carried is abandoned, and `unsent` still reports it. */
    abandon() {
      abandoned = true;
    },
    /** A request carried `carried`: accepted it becomes intent, refused it is dropped, lost or never sent it waits. */
    answer(carried: string, outcome: CodexSettingsOutcome) {
      carrying = undefined;
      if (outcome === 'lost') lost = pending === carried;
      if (outcome === 'lost' || outcome === 'unsent') return;
      if (outcome === 'accepted') intent = carried;
      if (pending === carried || pending === intent) pending = undefined;
    },
  });
}

export type CodexSelection = ReturnType<typeof createCodexSelection>;

// ------------------------------------------------------------------------------------------------
//                Thread Knowledge
// ------------------------------------------------------------------------------------------------

export const CODEX_THREAD_REPORTED: CodexThreadValue = Object.freeze({ session: false, restored: false, certain: true });

/** What the thread holds once Codex answered a request that carried `write`. */
export function codexThreadAfter(before: CodexThreadValue, write: CodexSettingWrite | undefined, outcome: CodexSettingsOutcome): CodexThreadValue {
  if (!write || outcome === 'refused' || outcome === 'unsent') return before;
  return { key: write.key, value: write.value, session: true, restored: write.purpose === 'restore', certain: outcome === 'accepted' };
}

/** What an opening reported for a setting it did not carry: the thread's value as Codex holds it. */
export function codexThreadReported(before: CodexThreadValue, key: CodexConfigurationKey, reported: CodexJsonValue | undefined): CodexThreadValue {
  if (reported === undefined) return before;
  const same = before.key === key && isDeepStrictEqual(before.value, reported);
  return { key, value: reported, session: before.session, restored: before.session && before.restored && same, certain: true };
}

/** Whether the thread moved from the value it was found with, so a close returns it. */
export function codexMovedFromFound(thread: CodexThreadValue, found: CodexFoundValue | undefined, key: CodexConfigurationKey): boolean {
  if (!found) return false;
  if (!thread.certain) return true;
  if (thread.value === undefined) return false;
  return thread.key !== key || !isDeepStrictEqual(thread.value, found.value);
}

// ------------------------------------------------------------------------------------------------
//                One Setting
// ------------------------------------------------------------------------------------------------

/** What one request carries for a setting, which Codex's answer to that request settles. */
export interface CodexSettingPlan {
  readonly write?: CodexSettingWrite;
  /** The selection this request carries: accepted it becomes intent, refused it is dropped. */
  readonly carried?: string;
  /** Codex's own value is unknown, so Codex default cannot return: the thread keeps this value. */
  readonly unknown?: CodexJsonValue;
  /** The thread certainly holds Codex's own value already, so Codex default needs no write. */
  readonly adopt?: true;
}

/** What a close returns: the found value, the model's default effort, or nothing it can send. */
export interface CodexFoundPlan {
  readonly write?: CodexSettingWrite;
  readonly defaulted?: true;
  readonly unrestorable?: true;
}

export interface CodexScalarSettingSpec {
  readonly key: CodexConfigurationKey;
  /** The parameter carrying the setting on each request it travels on. */
  readonly names: Readonly<Partial<Record<CodexSettingRoute, string>>>;
  /** Codex's own value for the setting now (what Codex default means), undefined when unknown. */
  readonly own: () => CodexJsonValue | undefined;
  /**
   * The value Codex keeps through a change of what decides its own value (the thread's own effort through a model
   * change); a restored value other than it follows that change and is written again.
   */
  readonly kept?: () => CodexJsonValue | undefined;
}

export type CodexScalarSetting = ReturnType<typeof createCodexScalarSetting>;

/** Codex default's write for a thread holding `thread`, from Codex's own value and what Codex keeps. */
export function codexDefaultPlan(key: CodexConfigurationKey, thread: CodexThreadValue, own: CodexJsonValue | undefined,
  kept: (() => CodexJsonValue | undefined) | undefined): Omit<CodexSettingPlan, 'carried'> {
  if (!thread.session) return {};
  if (thread.restored && thread.certain) {
    const follows = kept !== undefined && own !== undefined && !isDeepStrictEqual(own, thread.value) && !isDeepStrictEqual(thread.value, kept());
    return follows ? { write: { key, value: own!, purpose: 'restore' } } : {};
  }
  if (own === undefined) return { unknown: thread.value ?? null };
  if (thread.certain && thread.key === key && isDeepStrictEqual(own, thread.value)) return { adopt: true };
  return { write: { key, value: own, purpose: 'restore' } };
}

/** A setting that travels as one parameter: approval policy, approvals reviewer, model or effort. */
export function createCodexScalarSetting(spec: CodexScalarSettingSpec) {
  const selection = createCodexSelection();
  const queue = createCodexWriteQueue();
  let found: CodexFoundValue | undefined;
  let thread = CODEX_THREAD_REPORTED;
  /** Codex's own value as an opening reported it, for a setting the opening did not carry and the session never wrote. */
  let reportedOwn: CodexJsonValue | undefined;
  let reportedNone = false;
  /** An opening reported the thread's value in a form the provider cannot read, so no value is Codex's own for it. */
  let reportedUnreadable = false;
  /** A forked thread runs the value it was forked with until the session changes it, so that is its Codex default. */
  let forked = false;
  const own = () => reportedUnreadable ? undefined : spec.own() ?? (forked && found?.own ? found.value : undefined);

  const plan = (route: CodexSettingRoute): CodexSettingPlan => {
    if (spec.names[route] === undefined) return {};
    const target = selection.current();
    const carried = selection.pending();
    const base = carried === undefined ? {} : { carried };
    if (target !== CODEX_DEFAULT_OPTION_ID) return { ...base, write: { key: spec.key, value: target, purpose: 'choice' } };
    return { ...base, ...codexDefaultPlan(spec.key, thread, own(), spec.kept) };
  };

  return Object.freeze({
    key: spec.key,
    selection,
    queue,
    plan,
    /** The parameter `route` sends `plan`'s write as. */
    name: (route: CodexSettingRoute) => spec.names[route],
    reportedOwn: () => reportedOwn,
    /** An opening reported the thread has no effort of its own, so Codex runs its model's default. */
    reportedNone: () => reportedNone,
    reportedUnreadable: () => reportedUnreadable,
    thread: () => thread,
    found: () => found,
    /** A request carrying `planned` went to Codex. */
    sent(planned: CodexSettingPlan) {
      if (planned.carried !== undefined) selection.carry(planned.carried);
    },
    answer(planned: CodexSettingPlan, outcome: CodexSettingsOutcome) {
      if (planned.adopt) thread = { ...thread, restored: true };
      thread = codexThreadAfter(thread, planned.write, outcome);
      if (planned.carried !== undefined) selection.answer(planned.carried, outcome);
    },
    observeOpening(kind: 'started' | 'forked' | 'resumed', reported: CodexJsonValue | undefined, noValue: boolean, carried: CodexSettingWrite | undefined,
      unreadable = false) {
      if (!found) {
        forked = kind === 'forked';
        const value = carried ? carried.value : reported;
        found = { ...(value === undefined ? {} : { value }), own: kind !== 'resumed' || !carried, ...(value === undefined && noValue ? { none: true as const } : {}) };
      }
      if (carried) return;
      if (!thread.session) reportedUnreadable = unreadable;
      if (kind !== 'forked' && !thread.session) {
        if (reported !== undefined) reportedOwn = reported;
        if (noValue) reportedNone = true;
      }
      thread = codexThreadReported(thread, spec.key, reported);
    },
    /** What a close sends to return the setting to the value it was found with. */
    returning(): CodexFoundPlan {
      if (!codexMovedFromFound(thread, found, spec.key)) return {};
      if (found!.own && found!.none) return { defaulted: true };
      if (spec.names.update === undefined || !found!.own || found!.value === undefined) return { unrestorable: true };
      return { write: { key: spec.key, value: found!.value, purpose: 'found' } };
    },
    /** Records Codex's answer to a close's write. */
    returned(write: CodexSettingWrite | undefined, outcome: CodexSettingsOutcome) {
      thread = codexThreadAfter(thread, write, outcome);
    },
  });
}
