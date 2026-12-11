// ------------------------------------------------------------------------------------------------
//                nativeSettings.ts - A Codex session's settings: one controller each, asked by every request that carries one - Dependencies: settingController, permissionsSetting, collaborationMode
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import type { AgentSessionConfiguration } from '@agen-ai/agent-protocol';

import { CODEX_DEFAULT_OPTION_ID, codexSessionSelections } from '../configurationCatalog.js';
import { codexDefaultModel, codexEffectiveSettings, codexListedModel, type CodexConfigurationKey, type CodexEffectiveSettings } from '../effectiveSettings.js';
import { codexObject } from '../nativeTolerance.js';
import { codexRecord, codexString, type CodexJsonObject, type CodexJsonValue } from '../protocol.js';
import { createCodexCollaborationModes, type CodexCollaborationModes, type CodexPreparedInteractionMode } from './collaborationMode.js';
import { codexResolvedThreadValues, codexUnreadableThreadValues } from './nativeParameters.js';
import { createCodexPermissionsSetting, PROFILE, SANDBOX, type CodexPermissionsPlan } from './permissionsSetting.js';
import { createCodexScalarSetting, createCodexWriteQueue, type CodexSettingPlan, type CodexSettingRoute, type CodexSettingsOutcome, type CodexSettingWrite } from './settingController.js';
import type { CodexUnrestoredSetting } from './unrestoredSettings.js';

export type { CodexSettingsOutcome } from './settingController.js';
export {
  codexConfigurationUnreadWarning, codexCredentialStoresWarning, codexDecryptionPendingWarning, codexUnrestoredSettingWarning, type CodexUnrestoredSetting,
} from './unrestoredSettings.js';

export type CodexOpeningKind = 'started' | 'forked' | 'resumed';

export interface CodexSettingsProposal {
  readonly params: CodexJsonObject;
  /** Records Codex's answer to the request carrying `params`; only the first call counts. */
  readonly settle: (outcome: CodexSettingsOutcome) => void;
}

/** A turn's proposal, which goes to Codex only once its `turn/start` does; until `sending`, a close counts it unsent. */
export interface CodexTurnSettingsProposal extends CodexSettingsProposal {
  readonly sending: () => void;
}

export type CodexConfigurationRead = (signal: AbortSignal | undefined) => Promise<CodexJsonValue>;

export interface CodexSettingsRestoration extends CodexSettingsProposal {
  /** Settings the thread keeps because their found value is unknown or cannot be sent. */
  readonly unrestorable: readonly CodexConfigurationKey[];
}

export interface CodexSessionNativeSettings {
  /** The session's configuration at its creation: each selection waits for the first request that carries it. */
  readonly configure: (configuration: AgentSessionConfiguration) => void;
  /** A member's selection: it waits for the next request that carries it, and becomes intent once Codex accepts it. */
  readonly select: (configuration: AgentSessionConfiguration) => void;
  /** The session's configuration as the member sees it: each setting's waiting selection, else its intent. */
  readonly configuration: () => AgentSessionConfiguration;
  /** A waiting selection only an opening carries (a sandbox mode), so the next turn opens the thread in a new process. */
  readonly needsOpening: () => boolean;
  /** Before an opening, reads the session's own Codex configuration, which Codex binds as `thread/start` creates the thread. */
  readonly prepare: (read: CodexConfigurationRead, signal: AbortSignal | undefined) => Promise<void>;
  /**
   * Parameters for `thread/start`, `thread/resume` and `thread/fork`, settled by `settleOpening` from Codex's reply.
   * A draft until `sending`, which the request's admission to the transport calls.
   */
  readonly opening: (signal?: AbortSignal) => Promise<{ readonly params: CodexJsonObject; readonly sending: () => void }>;
  readonly settleOpening: (outcome: CodexSettingsOutcome) => void;
  /** An opening's answer: the found values, Codex's own values and what the thread holds. */
  readonly observeOpening: (kind: CodexOpeningKind, result: CodexJsonValue) => void;
  /** Parameters for `turn/start`, with the collaboration mode `collaboration.prepare` found for the turn. */
  readonly turn: (interactionMode: CodexPreparedInteractionMode, signal?: AbortSignal) => Promise<CodexTurnSettingsProposal>;
  /** The plan turn's closing `thread/settings/update`, returning the mode found before the plan. */
  readonly planReturn: (signal?: AbortSignal) => Promise<CodexSettingsProposal>;
  /** The close's `thread/settings/update`, returning every setting that moved from its found value, plan mode included. */
  readonly restoration: (signal?: AbortSignal) => Promise<CodexSettingsRestoration>;
  /** Whether a setting may have moved from its found value, plan mode included, or a request may still move one; records nothing. */
  readonly moved: () => boolean;
  /** Whether the close's restore may send a write: a moved setting it can return, or a request that wrote one awaits Codex. */
  readonly restoreDue: () => boolean;
  /** The settings with a member's selection no request has carried yet: Codex never had it. */
  readonly unapplied: () => readonly CodexConfigurationKey[];
  /**
   * The close began: no later request carries a waiting selection, an opening the close waits for included, and a
   * request drafted but never sent will not be, so it changed nothing.
   */
  readonly abandonSelections: () => void;
  readonly collaboration: Pick<CodexCollaborationModes, 'observeOpening' | 'observe' | 'prepare' | 'keepsPlan'>;
  /** Settings Codex default could not restore since the last call, each reported once per return to it. */
  readonly takeUnrestored: () => readonly CodexUnrestoredSetting[];
  /** A turn that never started reported nothing; its warnings wait for the next turn. */
  readonly returnUnrestored: (settings: readonly CodexUnrestoredSetting[]) => void;
}

const BOTH = { opening: true, turn: true, update: true } as const;
const names = (name: string, routes: Partial<Record<CodexSettingRoute, true>>) => Object.fromEntries(Object.keys(routes).map((route) => [route, name]));

/**
 * One controller per setting, each the only place its value is decided. A member's choice is always sent; Codex default
 * sends Codex's own value once while a value this session sent may be on the thread. Codex's own value is what an opening
 * reported for a setting it did not carry and the session never wrote; else, for a thread the session started, the
 * session's own configuration as read at that start, and for model and effort Codex's default model and that model's
 * default effort (also the effort of a thread reported with none; an effort counts only if the model in effect lists
 * it). Codex keeps a written effort when the model changes, so a restored effort other than the thread's own is written
 * again when the model in effect changes its default. A value known from none of these cannot be restored: the thread
 * keeps it and the turn says so, once until it is known again.
 */
export function createCodexSessionNativeSettings(effective: () => CodexEffectiveSettings | undefined): CodexSessionNativeSettings {
  let sessionConfigured: CodexEffectiveSettings['configured'] | undefined;
  /** The session's own configuration as Codex bound it, once the session's start created the thread. */
  let created: CodexEffectiveSettings['configured'] | undefined;
  let shape: AgentSessionConfiguration | undefined;
  let unrestored: CodexUnrestoredSetting[] = [];
  const reported = new Set<CodexConfigurationKey>();
  const collaboration = createCodexCollaborationModes();
  const collaborationQueue = createCodexWriteQueue();
  /**
   * Every request still awaiting Codex's answer: whether it writes a setting, and whether it went to Codex. A close
   * counts each one that went as lost, and one that never went as unsent.
   */
  const inflight = new Map<(outcome: CodexSettingsOutcome) => void, { readonly writes: boolean; sent: boolean }>();
  const tracked = (settle: (outcome: CodexSettingsOutcome) => void, writes: boolean, sent = true) => {
    let settled = false;
    const entry = { writes, sent };
    const once = (outcome: CodexSettingsOutcome) => {
      if (settled) return;
      settled = true;
      inflight.delete(once);
      settle(outcome);
    };
    inflight.set(once, entry);
    return { settle: once, sending: () => { entry.sent = true; } };
  };
  const unansweredWrite = () => [...inflight.values()].some(({ writes, sent }) => writes && sent);

  const ownModel = () => model.reportedUnreadable() ? undefined
    : model.reportedOwn() ?? (created && (created.model ?? codexDefaultModel(effective())?.model));
  const threadEffort = () => effort.reportedOwn() ?? created?.reasoning_effort;
  const approval = createCodexScalarSetting({ key: 'approval_policy', names: names('approvalPolicy', BOTH), own: () => approval.reportedOwn() ?? created?.approval_policy });
  const reviewer = createCodexScalarSetting({ key: 'approvals_reviewer', names: names('approvalsReviewer', BOTH), own: () => reviewer.reportedOwn() ?? created?.approvals_reviewer });
  const model = createCodexScalarSetting({ key: 'model', names: names('model', { turn: true, update: true }), own: ownModel });
  const effort = createCodexScalarSetting({
    key: 'reasoning_effort', names: names('effort', { turn: true, update: true }), kept: threadEffort,
    own: () => {
      const chosen = model.selection.current();
      const listed = codexListedModel(effective(), chosen !== CODEX_DEFAULT_OPTION_ID ? chosen : codexString(ownModel()));
      const supported = (value: CodexJsonValue | undefined) => value !== undefined && listed !== undefined
        && (!listed.reasoningEfforts.length || listed.reasoningEfforts.some((entry) => entry.effort === value));
      return [effort.reportedOwn(), created?.reasoning_effort].find(supported)
        ?? (created !== undefined || effort.reportedNone() ? listed?.defaultReasoningEffort?.effort : undefined);
    },
  });
  const permissions = createCodexPermissionsSetting((key) => created?.[key]);
  const scalars = [approval, reviewer, model, effort];
  const queues = [...scalars.map((setting) => setting.queue), permissions.queue];
  const idle = (signal: AbortSignal | undefined, also: readonly ReturnType<typeof createCodexWriteQueue>[] = []) =>
    Promise.all([...queues, ...also].map((queue) => queue.idle(signal)));

  /** One request's plans for every setting it travels with and the parameters they send; nothing is recorded yet. */
  const draft = (route: CodexSettingRoute) => {
    const plans = scalars.map((setting) => [setting, setting.plan(route)] as const);
    const pair = permissions.plan(route);
    const params: Record<string, CodexJsonValue> = {};
    for (const [setting, plan] of plans) if (plan.write) params[setting.name(route)!] = plan.write.value;
    if (pair.write) params[permissions.name(route, pair.write.key)!] = pair.write.value;
    return { plans, pair, params };
  };

  /**
   * The drafted request goes to Codex: what it carries is recorded, and every queue waits for the answer that settles it.
   * One not yet `sent` goes once its `sending` is called.
   */
  const propose = ({ plans, pair, params }: ReturnType<typeof draft>, extra?: CodexSettingsProposal, sent = true) => {
    const unknown: CodexUnrestoredSetting[] = [];
    const note = (key: CodexConfigurationKey, plan: Omit<CodexSettingPlan, 'carried'>) => {
      if (plan.unknown !== undefined) unknown.push({ key, kept: plan.unknown });
      else if (plan.write || plan.adopt) {
        reported.delete(key);
        unrestored = unrestored.filter((setting) => setting.key !== key);
      }
    };
    for (const [setting, plan] of plans) note(setting.key, plan);
    note(pair.write?.key ?? pair.key ?? PROFILE, pair);
    for (const setting of unknown) {
      if (!reported.has(setting.key)) unrestored.push(setting);
      reported.add(setting.key);
    }
    const done = [...queues.map((queue) => queue.begin()), ...(extra ? [collaborationQueue.begin()] : [])];
    for (const [setting, plan] of plans) setting.sent(plan);
    permissions.sent(pair as CodexPermissionsPlan);
    const { settle, sending } = tracked((outcome: CodexSettingsOutcome) => {
      for (const [setting, plan] of plans) setting.answer(plan, outcome);
      permissions.answer(pair as CodexPermissionsPlan, outcome);
      extra?.settle(outcome);
      for (const finish of done) finish();
    }, Object.keys({ ...params, ...extra?.params }).length > 0, sent);
    return {
      params: { ...params, ...extra?.params },
      carried: (key: CodexConfigurationKey): CodexSettingWrite | undefined => key === PROFILE || key === SANDBOX
        ? (pair.write?.key === key ? pair.write : undefined) : plans.find(([setting]) => setting.key === key)?.[1].write,
      settle,
      sending,
    };
  };
  let opening: ReturnType<typeof propose> | undefined;

  const selectAll = (configuration: AgentSessionConfiguration) => {
    shape = configuration;
    for (const [key, optionId] of codexSessionSelections(configuration)) {
      if (key === PROFILE || key === SANDBOX) permissions.selection(key).select(optionId);
      else scalars.find((setting) => setting.key === key)!.selection.select(optionId);
    }
  };
  const current = (key: CodexConfigurationKey) => key === PROFILE || key === SANDBOX
    ? permissions.selection(key).current() : scalars.find((setting) => setting.key === key)?.selection.current();

  return Object.freeze<CodexSessionNativeSettings>({
    configure: selectAll,
    select: selectAll,
    configuration() {
      if (!shape || shape.kind !== 'selected') throw new Error('Codex requires selectable session configuration.');
      return Object.freeze({ ...shape, selections: Object.freeze(shape.selections.map((entry) => {
        const optionId = current(entry.key as CodexConfigurationKey) ?? (entry.value.fieldKind === 'single_select' ? entry.value.optionId : undefined);
        return entry.value.fieldKind !== 'single_select' || optionId === entry.value.optionId ? entry : Object.freeze({ ...entry, value: Object.freeze({ ...entry.value, optionId: optionId! }) });
      })) });
    },
    needsOpening: () => permissions.needsOpening(),
    async prepare(read, signal) {
      sessionConfigured = undefined;
      try {
        const configRead = await read(signal);
        if (codexObject(codexRecord(configRead).config)) sessionConfigured = codexEffectiveSettings(configRead, null).configured;
      } catch {
        if (signal?.aborted) throw signal.reason;
      }
    },
    async opening(signal) {
      opening?.settle('lost');
      await idle(signal);
      opening = propose(draft('opening'), undefined, false);
      return { params: opening.params, sending: opening.sending };
    },
    settleOpening(outcome) {
      const settling = opening;
      opening = undefined;
      settling?.settle(outcome);
    },
    observeOpening(kind, result) {
      const values = codexResolvedThreadValues(result);
      const unreadable = codexUnreadableThreadValues(result);
      const noEffort = codexRecord(result).reasoningEffort === null;
      const carried = (key: CodexConfigurationKey) => opening?.carried(key);
      if (kind === 'started') created = sessionConfigured;
      if (kind !== 'forked') sessionConfigured = undefined;
      for (const setting of scalars) {
        setting.observeOpening(kind, values[setting.key], setting.key === 'reasoning_effort' && noEffort, carried(setting.key), unreadable.has(setting.key));
      }
      permissions.observeOpening(kind, { [PROFILE]: values[PROFILE], [SANDBOX]: values[SANDBOX] }, carried(PROFILE) ?? carried(SANDBOX), unreadable);
    },
    async turn(interactionMode, signal) {
      await idle(signal, [collaborationQueue]);
      const drafted = draft('turn');
      // A mode the turn cannot send fails it here, before any queue waits for an answer that will never come.
      const plans = propose(drafted, collaboration.turn(interactionMode, drafted.params), false);
      return { params: plans.params, settle: plans.settle, sending: plans.sending };
    },
    async planReturn(signal) {
      await collaborationQueue.idle(signal);
      const finish = collaborationQueue.begin();
      const proposal = collaboration.restoration();
      return { params: proposal.params, settle: tracked((outcome) => { proposal.settle(outcome); finish(); }, Object.keys(proposal.params).length > 0).settle };
    },
    async restoration(signal) {
      // A request never sent changed nothing. One sent that writes a setting is settled by Codex's answer, which the close
      // waits for within its deadline; at the deadline, one still unanswered may or may not be on the thread, and the
      // restore counts it so. One that writes none has nothing to tell the restore, and any pick it carried may have
      // reached Codex.
      for (const [settle, { sent, writes }] of [...inflight]) if (!sent) settle('unsent'); else if (!writes) settle('lost');
      try {
        await idle(signal, [collaborationQueue]);
      } catch (error) {
        for (const [settle] of [...inflight]) settle('lost');
        throw error;
      }
      const finish = [...queues, collaborationQueue].map((queue) => queue.begin());
      const params: Record<string, CodexJsonValue> = {};
      const writes = new Map<CodexConfigurationKey, CodexSettingWrite>();
      const unrestorable: CodexConfigurationKey[] = [];
      const returning = [...scalars.map((setting) => [setting.key, setting.returning()] as const), [PROFILE, permissions.returning()] as const];
      for (const [key, plan] of returning) {
        if (plan.write) writes.set(plan.write.key, plan.write);
        if (plan.unrestorable) unrestorable.push(key);
      }
      if (returning.some(([key, plan]) => key === 'reasoning_effort' && plan.defaulted)) {
        const after = writes.get('model')?.value ?? model.thread().value;
        const value = codexListedModel(effective(), codexString(after))?.defaultReasoningEffort?.effort;
        if (value === undefined) unrestorable.push('reasoning_effort');
        else if (!isDeepStrictEqual(value, effort.thread().value)) writes.set('reasoning_effort', { key: 'reasoning_effort', value, purpose: 'found' });
      }
      for (const write of writes.values()) params[write.key === PROFILE ? 'permissions' : scalars.find((setting) => setting.key === write.key)!.name('update')!] = write.value;
      const mode = collaboration.restoration();
      let settled = false;
      return {
        params: { ...params, ...mode.params }, unrestorable,
        settle(outcome) {
          if (settled) return;
          settled = true;
          for (const setting of scalars) setting.returned(writes.get(setting.key), outcome);
          permissions.returned(writes.get(PROFILE), outcome);
          mode.settle(outcome);
          for (const done of finish) done();
        },
      };
    },
    moved: () => unansweredWrite() || collaboration.keepsPlan()
      || [...scalars.map((setting) => setting.returning()), permissions.returning()].some((plan) => Object.keys(plan).length > 0),
    restoreDue: () => unansweredWrite() || Object.keys(collaboration.restoration().params).length > 0
      || [...scalars.map((setting) => setting.returning()), permissions.returning()].some((plan) => plan.write !== undefined || plan.defaulted === true),
    unapplied: () => [...scalars.filter((setting) => setting.selection.unsent()).map((setting) => setting.key),
      ...([PROFILE, SANDBOX] as const).filter((key) => permissions.selection(key).unsent())],
    abandonSelections() {
      for (const setting of scalars) setting.selection.abandon();
      for (const key of [PROFILE, SANDBOX] as const) permissions.selection(key).abandon();
      for (const [settle, { sent }] of [...inflight]) if (!sent) settle('unsent');
    },
    collaboration,
    takeUnrestored() {
      const taken = unrestored;
      unrestored = [];
      return taken;
    },
    returnUnrestored(settings) {
      unrestored = [...settings, ...unrestored];
    },
  });
}
