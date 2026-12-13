// ------------------------------------------------------------------------------------------------
//                permissionsSetting.ts - A session's permission profile and sandbox mode, which replace each other - Dependencies: settingController
// ------------------------------------------------------------------------------------------------

import { CODEX_DEFAULT_OPTION_ID } from '../configurationCatalog.js';
import type { CodexConfigurationKey } from '../effectiveSettings.js';
import type { CodexJsonValue } from '../protocol.js';
import {
  CODEX_THREAD_REPORTED,
  codexDefaultPlan,
  codexMovedFromFound,
  codexThreadAfter,
  codexThreadReported,
  createCodexSelection,
  createCodexWriteQueue,
  type CodexFoundPlan,
  type CodexFoundValue,
  type CodexSettingPlan,
  type CodexSettingRoute,
  type CodexSettingsOutcome,
  type CodexSettingWrite,
} from './settingController.js';

export const PROFILE = 'permission_profile' as const;
export const SANDBOX = 'sandbox_mode' as const;
type PermissionKey = typeof PROFILE | typeof SANDBOX;
const KEYS: readonly PermissionKey[] = [PROFILE, SANDBOX];
/** A sandbox mode travels only on openings: `turn/start` and `thread/settings/update` take a sandbox only as a policy object. */
const NAMES: Readonly<Record<CodexSettingRoute, Partial<Record<PermissionKey, string>>>> = {
  opening: { [PROFILE]: 'permissions', [SANDBOX]: 'sandbox' },
  turn: { [PROFILE]: 'permissions' },
  update: { [PROFILE]: 'permissions' },
};

export interface CodexPermissionsPlan extends Omit<CodexSettingPlan, 'carried'> {
  /** The selections this request carries, by key. */
  readonly carried: Readonly<Partial<Record<PermissionKey, string>>>;
  /** The key the plan is about: the one it writes, else the one the thread last took. */
  readonly key?: PermissionKey;
}

/**
 * The permission profile and the sandbox mode as one setting: a member chooses at most one, a request carries at
 * most one, and Codex default returns through Codex's own value of the one last written, else of the other.
 */
export function createCodexPermissionsSetting(own: (key: PermissionKey) => CodexJsonValue | undefined) {
  const selections = { [PROFILE]: createCodexSelection(), [SANDBOX]: createCodexSelection() };
  const queue = createCodexWriteQueue();
  const found = new Map<PermissionKey, CodexFoundValue>();
  const reportedOwn = new Map<PermissionKey, CodexJsonValue>();
  /** An opening reported one of the pair in a form the provider cannot read, so the pair has no value of Codex's own. */
  let reportedUnreadable = false;
  let thread = CODEX_THREAD_REPORTED;

  const pendingSelections = () => Object.fromEntries(KEYS.flatMap((key) => {
    const pending = selections[key].pending();
    return pending === undefined ? [] : [[key, pending]];
  })) as Partial<Record<PermissionKey, string>>;
  let forked = false;
  /** A forked thread runs the value it was forked with until the session changes it, so that is its Codex default. */
  const ownOf = (key: PermissionKey) => reportedOwn.get(key) ?? own(key) ?? (forked && found.get(key)?.own ? found.get(key)?.value : undefined);

  const plan = (route: CodexSettingRoute): CodexPermissionsPlan => {
    const names = NAMES[route];
    const carried = pendingSelections();
    const chosen = KEYS.find((key) => selections[key].current() !== CODEX_DEFAULT_OPTION_ID);
    if (chosen) {
      // A sandbox mode chosen on a route that cannot carry it waits for the next opening, with what it replaces.
      if (names[chosen] === undefined) return { carried: {} };
      return { carried, write: { key: chosen, value: selections[chosen].current(), purpose: 'choice' } };
    }
    if (!thread.session) return { carried };
    const last = (thread.key as PermissionKey | undefined) ?? PROFILE;
    const other = last === PROFILE ? SANDBOX : PROFILE;
    for (const key of reportedUnreadable ? [] : [last, other]) {
      const value = ownOf(key);
      if (value === undefined) continue;
      if (names[key] === undefined) return { carried: {} };
      const planned = codexDefaultPlan(key, key === last ? thread : { ...thread, key, restored: false }, value, undefined);
      return { carried, key, ...planned };
    }
    return { carried, key: last, ...codexDefaultPlan(last, thread, undefined, undefined) };
  };

  return Object.freeze({
    keys: KEYS,
    selection: (key: PermissionKey) => selections[key],
    queue,
    plan,
    name: (route: CodexSettingRoute, key: CodexConfigurationKey) => NAMES[route][key as PermissionKey],
    reportedOwn: (key: PermissionKey) => reportedOwn.get(key),
    /** A selection only an opening can carry is waiting, so the next turn opens the thread in a new process. */
    needsOpening(): boolean {
      if (Object.keys(pendingSelections()).length === 0) return false;
      return Object.keys(plan('turn').carried).length === 0 && Object.keys(plan('opening').carried).length > 0;
    },
    /** A request carrying `planned` went to Codex. */
    sent(planned: CodexPermissionsPlan) {
      for (const key of KEYS) {
        const carried = planned.carried[key];
        if (carried !== undefined) selections[key].carry(carried);
      }
    },
    answer(planned: CodexPermissionsPlan, outcome: CodexSettingsOutcome) {
      if (planned.adopt) thread = { ...thread, restored: true };
      thread = codexThreadAfter(thread, planned.write, outcome);
      for (const key of KEYS) {
        const carried = planned.carried[key];
        if (carried !== undefined) selections[key].answer(carried, outcome);
      }
    },
    observeOpening(kind: 'started' | 'forked' | 'resumed', reported: Readonly<Record<PermissionKey, CodexJsonValue | undefined>>, carried: CodexSettingWrite | undefined,
      unreadable: ReadonlySet<CodexConfigurationKey> = new Set()) {
      if (found.size === 0) forked = kind === 'forked';
      for (const key of KEYS) {
        if (found.has(key)) continue;
        const value = carried?.key === key ? carried.value : reported[key];
        found.set(key, { ...(value === undefined ? {} : { value }), own: kind !== 'resumed' || carried?.key !== key });
      }
      if (carried) return;
      if (!thread.session) reportedUnreadable = KEYS.some((key) => unreadable.has(key));
      for (const key of KEYS) {
        const value = reported[key];
        if (kind !== 'forked' && !thread.session && value !== undefined) reportedOwn.set(key, value);
      }
      const key = (thread.key as PermissionKey | undefined) ?? PROFILE;
      thread = codexThreadReported(thread, key, reported[key]);
    },
    /** A profile and a sandbox mode both return through the profile the thread was found with. */
    returning(): CodexFoundPlan {
      const key = (thread.key as PermissionKey | undefined) ?? PROFILE;
      if (!codexMovedFromFound(thread, found.get(key), key)) return {};
      const target = found.get(PROFILE);
      if (!target?.own || target.value === undefined) return { unrestorable: true };
      return { write: { key: PROFILE, value: target.value, purpose: 'found' } };
    },
    returned(write: CodexSettingWrite | undefined, outcome: CodexSettingsOutcome) {
      thread = codexThreadAfter(thread, write, outcome);
    },
  });
}

export type CodexPermissionsSetting = ReturnType<typeof createCodexPermissionsSetting>;
