// ------------------------------------------------------------------------------------------------
//                settingsModel.ts - What checklist item 7 and D60 require of a session's agent and model after each step: the enumerator's oracle (round 29)
// ------------------------------------------------------------------------------------------------

/**
 * The oracle knows nothing of the controller. It replays what OpenCode received (the driver's timeline: each request with
 * its fate, each job's end, another client's change, OpenCode's default changing, a turn running) and keeps three
 * facts: what OpenCode holds, who put it there (the session as found, the provider, another client) with what it held
 * before the provider's first change, and the member's intent. From item 7 and D60 alone it states what must hold.
 */
export type ModelSetting = 'agent' | 'model';
export const MODEL_SETTINGS: readonly ModelSetting[] = ['agent', 'model'];
/** A configuration field: the two settings, and the model's variant, written with it. */
export type ConfigurationKey = ModelSetting | 'variant';
/**
 * What OpenCode holds of each setting, by id: an agent's, or an `openai` model's with its variant after a colon
 * (`terra:none`; none for OpenCode's `default`); `UNREADABLE` for one it reports in no readable form.
 */
export type ModelValues = Partial<Record<ModelSetting, string>>;
export const UNREADABLE = '<unreadable>';
export const MODEL_DEFAULT = 'opencode-default';
/** Each model's variants as OpenCode lists them when the session opens; `menu-drops` takes `none` from Terra's. */
export const MENUS: Readonly<Record<string, readonly string[]>> = { sol: ['high'], terra: ['high', 'none'] };
/** A write's fate at OpenCode: applied and answered, refused, applied with its answer lost, lost unapplied, or answered unapplied. */
export type WriteFate = 'ok' | 'refused' | 'lost-applied' | 'lost' | 'ignored';
/**
 * A turn, a plan turn, a selection, OpenCode's own agent changing or going unread, or another client switching the
 * session's agent (to its own, or to OpenCode's `plan`, so a plan turn after it needs no switch).
 */
export type Step = 'turn' | 'plan' | 'select-agent' | 'select-agent-default' | 'select-model' | 'select-model-default' | 'default-changes'
  | 'default-unread' | 'other-client' | 'other-client-plan' | 'select-variant' | 'select-variant-default' | 'menu-drops';
/**
 * What happens while a job waits for request `at`: close, the turn's cancellation, or a selection; or while a turn runs
 * after its prompt: close, or the turn's cancellation (a selection then is refused before the controller, `settingsRunning.test.ts`).
 */
export type Interleaving = Readonly<{ at: number; op: 'close' | 'abort' | 'select-agent' }> | Readonly<{ at: 'running'; op: 'close' | 'abort' }>;

export interface SettingsScenario {
  readonly start: ModelValues;
  /** The session configuration's selections when it opens, as the catalog's option ids. */
  readonly configuration: ReadonlyMap<ConfigurationKey, string>;
  readonly steps: readonly Step[];
  /** A request's fate by its index among every request OpenCode receives: a write's, or `fail` for a read. */
  readonly fates: ReadonlyMap<number, WriteFate | 'fail'>;
  readonly interleaving?: Interleaving;
}

/** What each selection step selects, as the catalog's option ids. */
export const SELECTIONS: Readonly<Partial<Record<Step, readonly [ConfigurationKey, string]>>> = {
  'select-agent': ['agent', 'custom'], 'select-agent-default': ['agent', MODEL_DEFAULT],
  'select-model': ['model', 'openai/terra'], 'select-model-default': ['model', MODEL_DEFAULT],
  'select-variant': ['variant', 'none'], 'select-variant-default': ['variant', MODEL_DEFAULT],
};

export type Job = 'turn' | 'plan' | 'end' | 'select' | 'close';
/** The driver's timeline, in the order things happened. */
export type SettingsEvent =
  | Readonly<{ type: 'call'; job: number; kind: Job; selections?: ReadonlyMap<ConfigurationKey, string>;
    /** A selection's own field, and whether it chose that field's current option again. */
    selected?: Readonly<{ key: ConfigurationKey; reselected: boolean }> }>
  /** OpenCode's list for `model` changed: the next job reads it. */
  | Readonly<{ type: 'menu'; model: string; variants: readonly string[] }>
  | Readonly<{ type: 'request'; job: number; kind: 'read' | 'write'; setting?: ModelSetting; value?: string; fate: WriteFate | 'fail' | 'unsent';
    /** Close had begun when the job issued the request (not one close overtook while it was arriving). */
    afterClose?: boolean }>
  | Readonly<{ type: 'job'; job: number; resolved: boolean }>
  | Readonly<{ type: 'close-asked' }> | Readonly<{ type: 'running'; running: boolean }>
  /** The turn's cancellation: a job in progress is stopped before what it has not sent, and settled by what it has. */
  | Readonly<{ type: 'stopped' }>
  | Readonly<{ type: 'other-client'; value: string }> | Readonly<{ type: 'defaults'; agent: string | undefined }>;

type Owner = 'found' | 'provider' | 'other';
/**
 * A job as the driver called it: `late` when close was asked first, `restorable` once a plan turn's job has begun,
 * `stopped` when the turn's cancellation came while it ran.
 */
type Call = Extract<SettingsEvent, { type: 'call' }> & { late: boolean; restorable?: boolean; stopped?: boolean };
const LEAVE = Symbol('leave');
type Target = string | typeof LEAVE;

/** Every way the timeline departs from item 7 and D60; none for a controller that meets them. */
export function settingsViolations(scenario: SettingsScenario, events: readonly SettingsEvent[], reported: readonly string[]): string[] {
  const holds: ModelValues = { ...scenario.start };
  const owner: Record<ModelSetting, Owner> = { agent: 'found', model: 'found' };
  /** What the session held before the provider's first change it still holds, `undefined` when it held none. */
  const before: Partial<Record<ModelSetting, string | undefined>> = {};
  /** The member's intent: a value, or OpenCode's default (`undefined`); absent when the member chose nothing. */
  const intent = new Map<ModelSetting, string | undefined>();
  const pending = new Map(scenario.configuration);
  const defaults: Record<ModelSetting, string | undefined> = { agent: 'build', model: 'sol' };
  const violations: string[] = [];
  const requests = new Map<number, Extract<SettingsEvent, { type: 'request' }>[]>();
  let [running, asked] = [false, false];
  const menus: Record<string, readonly string[]> = { ...MENUS };
  /** EP-20261205-001 D1: a model is written without a variant its list lacks, OpenCode's default in its place; the intent keeps it. */
  const sendable = (pair: Target): Target => {
    if (typeof pair !== 'string') return pair;
    const [id, variant] = pair.split(':') as [string, string | undefined];
    return variant !== undefined && menus[id] !== undefined && !menus[id].includes(variant) ? id : pair;
  };
  const value = (setting: ModelSetting, option: string) => (option === MODEL_DEFAULT ? undefined : setting === 'model' ? option.split('/')[1]! : option);
  /** What a job asks for, by setting: a variant goes on the chosen model, or on the one the session holds (OpenCode's own when none). */
  const choices = (selections: ReadonlyMap<ConfigurationKey, string> | undefined) => {
    const asking = new Map<ModelSetting, string | undefined>();
    if (selections?.has('agent')) asking.set('agent', value('agent', selections.get('agent')!));
    const model = selections?.has('model') ? value('model', selections.get('model')!) : undefined;
    const variant = selections?.get('variant') === MODEL_DEFAULT ? undefined : selections?.get('variant');
    if (model !== undefined || variant !== undefined) {
      const id = model ?? holds.model?.split(':')[0] ?? defaults.model;
      asking.set('model', variant === undefined ? id : `${id}:${variant}`);
    } else if (selections?.has('model') || selections?.has('variant')) asking.set('model', undefined);
    return asking;
  };
  /** What the provider's put-back is: what it found, or OpenCode's own when it found none; nothing for one it cannot know. */
  const putBack = (setting: ModelSetting): Target => sendable(before[setting] === UNREADABLE ? LEAVE : before[setting] ?? defaults[setting] ?? LEAVE);
  /**
   * D1's one exception: a selection of a variant its target model's list lacks writes nothing and fails, unless it chose the
   * field's current option again, which completes with nothing written or taken.
   */
  const refusal = (call: Call): 'refused' | 'unchanged' | undefined => {
    const pair = call.kind === 'select' && call.selected?.key === 'variant' ? choices(call.selections).get('model') : undefined;
    if (pair === undefined || !pair.includes(':') || sendable(pair) === pair) return undefined;
    return call.selected?.reselected ? 'unchanged' : 'refused';
  };
  /** What a setting must hold: the member's choice, else the provider's put-back while it holds a value of the provider's, else anything. */
  const target = (setting: ModelSetting, asking: ReadonlyMap<ModelSetting, string | undefined>): Target => {
    const choice = asking.has(setting) ? asking.get(setting) : intent.get(setting);
    if (choice !== undefined) return sendable(choice);
    return owner[setting] === 'provider' ? putBack(setting) : LEAVE;
  };
  /**
   * What a plan turn puts back once it ends: the member's choice; else, while the provider holds the agent, its put-back
   * (OpenCode's current default for a session following it); else what the session holds, or OpenCode's default for
   * none. None at all (unknown, or unreadable) when plan mode's agent must not be written.
   */
  const planBack = (asking: ReadonlyMap<ModelSetting, string | undefined>): Target => {
    const choice = asking.has('agent') ? asking.get('agent') : intent.get('agent');
    if (choice !== undefined) return choice;
    if (owner.agent === 'provider') return putBack('agent');
    return holds.agent === UNREADABLE ? LEAVE : holds.agent ?? defaults.agent ?? LEAVE;
  };
  /** What a job may carry: a selection its own choices, a turn the configuration's pending ones; a restore (a plan turn's end) and close none. */
  const asking = (call: Call) => (call.kind === 'select' ? choices(call.selections) : call.kind === 'close' || call.kind === 'end' ? new Map() : choices(pending));
  const legitimate = (call: Call, setting: ModelSetting, written: string): boolean => {
    if (call.kind === 'close') return owner[setting] === 'provider' && written === putBack(setting);
    // A restore (a plan turn's end, like close) writes only a setting the provider changed, never another client's or OpenCode's.
    if (call.kind === 'end' && owner[setting] !== 'provider') return false;
    if (call.kind === 'plan' && setting === 'agent') {
      const later = new Map([...asking(call)].filter(([s]) => s !== 'agent'));
      return call.restorable === true && (written === 'plan' || written === target('agent', later));
    }
    return written === target(setting, asking(call));
  };
  const calls = new Map<number, Call>();
  let putting = false;
  /**
   * What the provider last learned a setting holds, from its own read or a write OpenCode answered, and whose that was.
   * Another client setting it back to that value, with no read between, changes nothing any report can show, so it is
   * judged as the provider knew it (a write unanswered, or a round trip through another value, unseen).
   */
  const seen = new Map<ModelSetting, Readonly<{ value: Target | undefined; owner: Owner }>>();
  /**
   * A write OpenCode left unanswered and unapplied, still owed: a report that does not show it decides nothing, and one
   * that does (another client setting that same value, which no report tells apart) is its effect, so the provider holds
   * that value again, what it found before the write its put-back (item 7, review 34 A).
   */
  const owing = new Map<ModelSetting, Readonly<{ value: string; found: string | undefined; owner: Owner; before: string | undefined }>>();
  const learn = (setting: ModelSetting) => seen.set(setting, { value: holds[setting], owner: owner[setting] });

  for (const event of events) {
    if (event.type === 'running') running = event.running;
    else if (event.type === 'close-asked') asked = true;
    else if (event.type === 'stopped') {
      for (const call of calls.values()) if (call.kind !== 'close') call.stopped = true;
    }
    else if (event.type === 'defaults') defaults.agent = event.agent;
    else if (event.type === 'menu') menus[event.model] = event.variants;
    else if (event.type === 'other-client') {
      const known = seen.get('agent');
      const owed = owing.get('agent');
      if (owed?.value === event.value) {
        if (owed.owner !== 'provider') before.agent = owed.found;
        else before.agent = owed.before;
        [holds.agent, owner.agent] = [event.value, 'provider'];
        if (holds.agent === before.agent) owner.agent = 'found';
        owing.delete('agent');
        // As the provider knows it: the value its write set, so that value set again is unseen.
        learn('agent');
      } else [holds.agent, owner.agent] = [event.value, known?.value === event.value ? known.owner : 'other'];
    }
    else if (event.type === 'call') calls.set(event.job, { ...event, late: asked && event.kind !== 'close' });
    else if (event.type === 'request') {
      const call = calls.get(event.job)!;
      const sent = requests.get(event.job) ?? [];
      // Plan mode's agent is temporary: judged as the job starts, it may be written only with a value its end can put back,
      // which is never a pending choice.
      if (sent.length === 0 && call.kind === 'plan') call.restorable = planBack(new Map()) !== LEAVE;
      requests.set(event.job, [...sent, event]);
      if (call.late) violations.push(`a ${call.kind} asked after close reached OpenCode`);
      if (call.kind === 'close') putting = true;
      else if (putting) violations.push(`a ${call.kind} reached OpenCode after close's put-back began`);
      if (event.kind === 'read' && event.fate === 'ok') for (const setting of MODEL_SETTINGS) learn(setting);
      if (event.kind !== 'write' || event.fate === 'unsent') continue;
      const setting = event.setting!;
      // Once close begins nothing but its own restore is written; a job it overtook is abandoned before it sends.
      if (event.afterClose && call.kind !== 'close') violations.push(`a ${call.kind} wrote ${setting} ${event.value} after close began`);
      if (running) violations.push(`${setting} ${event.value} written while a turn ran`);
      if (sendable(event.value!) !== event.value) violations.push(`${call.kind} wrote ${event.value}, a variant its model's list lacks`);
      if (refusal(call)) violations.push(`a selection of a variant its model lists not wrote ${setting} ${event.value}`);
      else if (!legitimate(call, setting, event.value!)) violations.push(`${call.kind} wrote ${setting} ${event.value}`);
      if (event.fate === 'lost') owing.set(setting, { value: event.value!, found: holds[setting] as string | undefined, owner: owner[setting], before: before[setting] });
      else owing.delete(setting);
      if (event.fate === 'ok' || event.fate === 'lost-applied') {
        if (owner[setting] !== 'provider') [before[setting], owner[setting]] = [holds[setting], 'provider'];
        holds[setting] = event.value;
        // The provider's value equal to what it found is no change at all: the setting is the session's own again.
        if (holds[setting] === before[setting]) owner[setting] = 'found';
      }
      // An answer tells the provider its write holds (OpenCode applies before answering); one answered unapplied it learns only from a read.
      if (event.fate === 'ok') learn(setting);
      else if (event.fate === 'ignored') seen.set(setting, { value: event.value, owner: 'provider' });
    } else {
      const call = calls.get(event.job)!;
      const sent = requests.get(event.job) ?? [];
      // OpenCode answered every write and the first read; a read-back that failed leaves each write possibly applied.
      // A write whose answer was lost, OpenCode having applied it, is decided by OpenCode's report right after it.
      const clean = sent.every((request, index) => request.fate === 'ok' || (request.kind === 'read' && request.fate === 'fail' && index > 0)
        || (request.kind === 'write' && request.fate === 'lost-applied' && sent[index + 1]?.kind === 'read' && sent[index + 1]?.fate === 'ok'));
      const label = `${call.kind} ${JSON.stringify(holds)}`;
      if (call.late) continue;
      const refused = refusal(call);
      if (refused === 'refused' && event.resolved) violations.push('a selection of a variant its model lists not completed');
      if (refused === 'unchanged' && clean && !event.resolved && !asked) violations.push('the current variant selected again failed');
      if (refused) continue;
      // OpenCode default puts back what the session held before; one OpenCode reported in no readable form never can.
      if (call.kind === 'select' && [...choices(call.selections)].some(([setting, chosen]) => chosen === undefined && owner[setting] === 'provider'
        && before[setting] === UNREADABLE)) {
        if (event.resolved) violations.push('a selection of OpenCode default over an unreadable value completed');
        if (sent.some((request) => request.kind === 'write')) violations.push('a selection of OpenCode default over an unreadable value wrote');
        continue;
      }
      if (call.kind === 'plan' && call.restorable === false) {
        if (sent.some((request) => request.kind === 'write')) violations.push('plan mode written with nothing to put back');
        else if (event.resolved && holds.agent !== 'plan') violations.push('a plan turn ran outside plan mode');
        continue;
      }
      // A plan turn's end whose read-back failed may say OpenCode did not confirm leaving plan mode; its write still landed.
      const unconfirmedEnd = call.kind === 'end' && sent.some((request) => request.fate === 'fail');
      // A job close overtook before it sent is abandoned, not applied; nothing else OpenCode answered may fail.
      if (clean && !event.resolved && !unconfirmedEnd && !asked && !call.stopped) violations.push(`a ${call.kind} OpenCode answered failed`);
      if (call.kind === 'select' && !clean && event.resolved) violations.push('a selection OpenCode did not accept completed');
      if (!clean || (!event.resolved && !unconfirmedEnd)) continue;
      if (!event.resolved) { /* left to the next job, which finds it held */ } else if (call.kind === 'select') {
        for (const [setting, chosen] of choices(call.selections)) intent.set(setting, chosen);
        pending.clear();
      } else if (call.kind === 'turn' || call.kind === 'plan') {
        // The configuration's selections are the member's once a turn's own requests carried them and OpenCode accepted
        // them; a plan turn leaves its agent pending for the next turn, and a restore carries none.
        for (const [setting, chosen] of choices(pending)) {
          if (call.kind === 'plan' && setting === 'agent') continue;
          intent.set(setting, chosen);
          pending.delete(setting);
          if (setting === 'model') pending.delete('variant');
        }
      }
      for (const setting of MODEL_SETTINGS) {
        // After a turn, the configuration's selections still pending are the member's choice too; after a restore they are
        // still unsent, so it holds the member's accepted choice or the provider's put-back.
        const must = call.kind === 'plan' && setting === 'agent' ? 'plan' : call.kind === 'close' ? (owner[setting] === 'provider' ? putBack(setting) : LEAVE)
          : call.kind === 'end' && owner[setting] !== 'provider' ? LEAVE : target(setting, call.kind === 'select' || call.kind === 'end' ? new Map() : choices(pending));
        // A close whose report failed before a later setting's restore cannot confirm the provider still owns it: unwritten,
        // and reported not restored.
        const unconfirmed = call.kind === 'close' && !sent.some((request) => request.kind === 'write' && request.setting === setting)
          && sent.some((request, index) => index > 0 && request.kind === 'read' && request.fate === 'fail');
        if (unconfirmed && must !== LEAVE && holds[setting] !== must) {
          if (!reported.includes('opencode_settings_not_restored')) violations.push(`close left ${setting} unconfirmed without reporting it`);
          continue;
        }
        if (must !== LEAVE && holds[setting] !== must) violations.push(`after ${label}: ${setting} should hold ${must}`);
        if (call.kind === 'close' && owner[setting] === 'provider' && must === LEAVE) {
          const code = before[setting] === UNREADABLE ? 'opencode_setting_unreadable' : 'opencode_default_not_restored';
          if (!reported.includes(code)) violations.push(`close kept ${setting} without reporting ${code}`);
        }
      }
    }
  }
  return violations;
}
