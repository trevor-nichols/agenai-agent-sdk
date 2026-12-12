// ------------------------------------------------------------------------------------------------
//                settingsJobs.ts - One settings job: OpenCode's report, the writes it plans, and what OpenCode's answers say (item 7) - Dependencies: settingOwnership
// ------------------------------------------------------------------------------------------------

import { setTimeout as delay } from 'node:timers/promises';

import { OPENCODE_REACH_PAUSE_MAX_MS, OPENCODE_REACH_PAUSE_MS } from './closeReach.js';
import {
  OPENCODE_AGENT_CONFIGURATION_KEY,
  OPENCODE_MODEL_CONFIGURATION_KEY,
  OPENCODE_VARIANT_CONFIGURATION_KEY,
  openCodeSelectedValue,
  type OpenCodeConfigurationKey,
  type OpenCodeSessionSelections,
} from './configurationCatalog.js';
import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';
import { nativeRecord } from './events/types.js';
import type { OpenCodeWriteOwner } from './joinedCalls.js';
import {
  OPENCODE_DEFAULT_VARIANT,
  OPENCODE_UNREADABLE,
  openCodeSettingTarget,
  sameOpenCodeSetting,
  settleOpenCodeSetting,
  writeOpenCodeSetting,
  type OpenCodeModelRef,
  type OpenCodeSetting,
  type OpenCodeSettingState,
  type OpenCodeSettingValue,
} from './settingOwnership.js';
import { parseOpenCodeSessionState, type OpenCodeSessionState, type OpenCodeSettingNotice } from './settingReports.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from './transport/client.js';
import { openCodeSendableModel, type OpenCodeVariantOmission } from './variantOmissions.js';

export const PLAN_AGENT = 'plan';
/** A write's exchange that ended with no answer from OpenCode (a reset or lost connection): no HTTP status, nor its caller's abort. */
const unanswered = (error: unknown) => error instanceof OpenCodeTransportError && error.diagnostics.status === undefined
  && error.category !== 'timeout' && error.category !== 'canceled';
export const SETTINGS: readonly OpenCodeSetting[] = ['agent', 'model'];
export type Kind = 'turn' | 'plan' | 'restore' | 'select' | 'close';

export class OpenCodeSessionSettingsError extends Error {
  constructor(readonly reasonCode: 'opencode_configuration_not_applied' | 'opencode_plan_agent_unavailable' | 'opencode_plan_agent_unrestorable'
    | 'opencode_model_reference_invalid' | 'opencode_setting_unreadable' | 'opencode_session_closed' | 'opencode_session_record_unreadable'
    | 'opencode_variant_not_offered') {
    super('OpenCode did not apply the selected session setting.');
    this.name = 'OpenCodeSessionSettingsError';
  }
}

export interface OpenCodeSettingsJob {
  readonly client: Pick<OpenCodeHttpClient, 'request'>;
  readonly effective: OpenCodeEffectiveSettings | undefined;
  readonly signal?: AbortSignal;
  readonly owner: OpenCodeWriteOwner;
  /** A failure that ends the job whatever stage it reached, so it runs again (close's server lost: `closeReach.ts`). */
  readonly gone?: (error: unknown) => boolean;
  /** Each variant the job leaves out, as the job decides it, before anything is written: its public operation reports it. */
  readonly omitted?: (omission: OpenCodeVariantOmission) => void;
  /** A selection's own field, and whether its value is the field's current option again: only that field refuses a value. */
  readonly selected?: Readonly<{ key: OpenCodeConfigurationKey; reselected: boolean }>;
}

interface Write { readonly setting: OpenCodeSetting; readonly value: OpenCodeSettingValue }
export interface Plan {
  readonly writes: readonly Write[];
  /** The intent each request sets once OpenCode accepts the job's writes (`undefined`: OpenCode default). */
  readonly intent: ReadonlyMap<OpenCodeSetting, OpenCodeSettingValue | undefined>;
  readonly unapplied: readonly OpenCodeSetting[];
  /** Every request the job carries was taken: none is left for a later job. */
  readonly complete: boolean;
  /** The current variant selected again while its model lacks it: nothing is written or taken. */
  readonly unchanged?: true;
}
/** `unheld`: the settings the job wrote that OpenCode's report after it does not show holding, or was not read. */
export type Ran = Readonly<{ outcome: 'reported' | 'unreported' | 'unconfirmed'; plan: Plan; unheld: readonly OpenCodeSetting[] }>;

/** A job whose put-back of what the session held is its purpose: a plan turn's end, close, or a selection returning a setting to OpenCode default. */
const restores = (kind: Kind, job: OpenCodeSettingsJob) => (kind === 'select'
  ? job.selected !== undefined && job.selected.key !== OPENCODE_AGENT_CONFIGURATION_KEY && !job.selected.reselected
  : kind === 'restore' || kind === 'close');

export function openCodeModelRef(ref: string, variant: string): OpenCodeModelRef {
  const separator = ref.indexOf('/');
  if (separator <= 0 || separator === ref.length - 1) throw new OpenCodeSessionSettingsError('opencode_model_reference_invalid');
  return { providerID: ref.slice(0, separator), id: ref.slice(separator + 1), variant };
}

/** The controller's records a job reads and settles: each setting's state and the notices. */
export interface OpenCodeSettingsBook {
  readonly shared: boolean;
  readonly warn?: (reasonCode: string) => void;
  readonly states: Record<OpenCodeSetting, OpenCodeSettingState>;
  readonly notice: (entry: OpenCodeSettingNotice) => void;
  /** OpenCode reported holding these settings as written: an earlier `unconfirmed` notice for them is void. */
  readonly confirmed: (settings: readonly OpenCodeSetting[]) => void;
  readonly closing: () => boolean;
}

export function createOpenCodeSettingsJobs(nativeSessionId: string, book: OpenCodeSettingsBook) {
  const path = `/api/session/${encodeURIComponent(nativeSessionId)}`;
  const { states, notice } = book;
  /** How many times an accepted job returned the model from a choice to OpenCode default: its put-back's intervals. */
  let returns = 0;
  const latest: Partial<Record<OpenCodeSetting, Promise<void>>> = {};
  const outstanding: Record<OpenCodeSetting, Map<Promise<void>, OpenCodeSettingValue>> = { agent: new Map(), model: new Map() };
  /** A session record OpenCode answered without (no object, no id) is missing evidence, never two absent settings. */
  const read = async (job: OpenCodeSettingsJob): Promise<OpenCodeSessionState> => {
    const answer = await job.client.request({ operation: 'session.get', method: 'GET', path, ...(job.signal ? { signal: job.signal } : {}) });
    const session = nativeRecord(nativeRecord(answer)?.data) ?? nativeRecord(answer);
    if (typeof session?.id !== 'string') throw new OpenCodeSessionSettingsError('opencode_session_record_unreadable');
    return parseOpenCodeSessionState(answer);
  };
  const own = (setting: OpenCodeSetting, effective: OpenCodeEffectiveSettings | undefined): OpenCodeSettingValue | undefined => (setting === 'agent'
    ? effective?.defaultAgent : effective?.defaultModel && openCodeModelRef(effective.defaultModel.ref, OPENCODE_DEFAULT_VARIANT));
  const abandoned = (kind: Kind) => (kind === 'select' ? new OpenCodeSessionSettingsError('opencode_session_closed')
    : new DOMException('The OpenCode session closed.', 'AbortError'));
  /**
   * A write OpenCode gave no answer to (its exchange reset, its server up) is no answer: OpenCode may still apply it.
   * Its session is read again after each pause until OpenCode's report shows the write's value, its effect (a report of
   * another decides nothing while its process lives: item 7), the write settles otherwise (`settled`: its process's
   * verified exit) or its client is let go, telling `first` of each read; a close job's server's exit (`gone`) runs the
   * job again.
   */
  async function undecided(job: OpenCodeSettingsJob, setting: OpenCodeSetting, written: unknown, settled?: Promise<void>,
    current: () => boolean = () => true, first?: (now: OpenCodeSessionState | undefined) => void): Promise<OpenCodeSessionState | undefined> {
    let ended = false;
    void settled?.then(() => { ended = true; });
    for (let wait = OPENCODE_REACH_PAUSE_MS; !ended && current(); wait = Math.min(2 * wait, OPENCODE_REACH_PAUSE_MAX_MS)) {
      const now = await read(job).catch((error: unknown) => {
        if (job.gone?.(error)) throw error;
        // Its client let go, or its job's deadline passed: nothing a read-back can still decide.
        if (error instanceof OpenCodeTransportError && error.category === 'canceled') ended = true;
        return undefined;
      });
      if (!current()) return undefined;
      first?.(now);
      if (now && sameOpenCodeSetting(setting, now[setting], written)) return now;
      await Promise.race([delay(wait, undefined, { ref: false }), settled].filter(Boolean));
    }
    return undefined;
  }

  /** The member's requests a job carries, by setting: a choice, or OpenCode default (`undefined`); a setting not asked about is absent. */
  function requested(selections: OpenCodeSessionSelections | undefined, current: OpenCodeSessionState, effective: OpenCodeEffectiveSettings | undefined,
    unapplied: OpenCodeSetting[]): Map<OpenCodeSetting, OpenCodeSettingValue | undefined> {
    const requests = new Map<OpenCodeSetting, OpenCodeSettingValue | undefined>();
    if (!selections) return requests;
    if (selections.has(OPENCODE_AGENT_CONFIGURATION_KEY)) requests.set('agent', openCodeSelectedValue(selections, OPENCODE_AGENT_CONFIGURATION_KEY));
    const model = openCodeSelectedValue(selections, OPENCODE_MODEL_CONFIGURATION_KEY);
    const variant = openCodeSelectedValue(selections, OPENCODE_VARIANT_CONFIGURATION_KEY);
    if (model !== undefined || variant !== undefined) {
      // A variant goes on the session's own model, never on OpenCode's default in place of one reported unreadable.
      const held = current.model;
      const ref = model ?? (held === OPENCODE_UNREADABLE ? undefined : held ? `${held.providerID}/${held.id}` : effective?.defaultModel?.ref);
      if (ref !== undefined) requests.set('model', openCodeModelRef(ref, variant ?? OPENCODE_DEFAULT_VARIANT));
      else unapplied.push('model');
    } else if (selections.has(OPENCODE_MODEL_CONFIGURATION_KEY) || selections.has(OPENCODE_VARIANT_CONFIGURATION_KEY)) requests.set('model', undefined);
    return requests;
  }

  /**
   * What a job writes, once OpenCode's report settled every setting: only where the session holds another value than it
   * must, a model's pair as the model's own read menu allows it (`openCodeSendableModel`), never the choice it records.
   */
  function plan(kind: Kind, current: OpenCodeSessionState, job: OpenCodeSettingsJob, selections: OpenCodeSessionSelections | undefined): Plan {
    const { effective } = job;
    const unapplied: OpenCodeSetting[] = [];
    const requests = kind === 'close' || kind === 'restore' ? new Map() : requested(selections, current, effective, unapplied);
    const writes: Write[] = [];
    const intent = new Map<OpenCodeSetting, OpenCodeSettingValue | undefined>();
    let complete = unapplied.length === 0;
    for (const setting of SETTINGS) {
      const state = states[setting];
      const holding = current[setting];
      if (kind === 'plan' && setting === 'agent') {
        // Refused only when OpenCode's agent list was read and lacks it; an unread list leaves it to OpenCode, whose own
        // refusal of the switch is reported. Plan mode's agent is temporary: written only with a value to put back.
        if (!effective?.unread?.includes('agents') && !effective?.agents.some((candidate) => candidate.id === PLAN_AGENT)) {
          throw new OpenCodeSessionSettingsError('opencode_plan_agent_unavailable');
        }
        // The turn's end puts back the member's accepted choice, never a pending one: a restore carries no selection.
        const back = state.choice ?? (state.ours !== undefined ? state.found?.value : holding) ?? effective?.defaultAgent;
        if (holding !== PLAN_AGENT && (back === undefined || back === OPENCODE_UNREADABLE)) throw new OpenCodeSessionSettingsError('opencode_plan_agent_unrestorable');
        // A session following OpenCode's default takes the default as it is now before plan mode's agent.
        const followed = own(setting, effective);
        const catchUp = state.choice === undefined && state.ours !== undefined && state.found?.value === undefined && holding !== PLAN_AGENT
          && followed !== undefined && !sameOpenCodeSetting(setting, holding, followed);
        if (catchUp) writes.push({ setting, value: followed! });
        if (!sameOpenCodeSetting(setting, catchUp ? followed : holding, PLAN_AGENT)) writes.push({ setting, value: PLAN_AGENT });
        // The member's request for the agent waits for the next turn, whose own requests carry it.
        if (requests.has(setting)) complete = false;
        continue;
      }
      // A plan turn's end puts back only what the provider still holds: a value another client chose, or one OpenCode
      // already held, stays.
      if (kind === 'restore' && state.ours === undefined) continue;
      const choice = kind === 'close' ? undefined : requests.has(setting) ? requests.get(setting) : state.choice;
      const target = openCodeSettingTarget(state, choice, own(setting, effective));
      // OpenCode default puts back what the session held before; one reported in no readable form never can, so the selection is refused.
      if (kind === 'select' && requests.has(setting) && target.kind === 'unreadable') throw new OpenCodeSessionSettingsError('opencode_setting_unreadable');
      if (requests.has(setting)) intent.set(setting, choice);
      if (target.kind === 'unknown' || target.kind === 'unreadable') {
        // Told once per value to turns; close, which has none to tell, reports every one it keeps.
        if (kind === 'close' || !sameOpenCodeSetting(setting, state.left, holding)) {
          state.left = holding as OpenCodeSettingValue;
          notice({ kind: target.kind === 'unknown' ? 'unrestored' : 'unreadable', setting,
            ...(holding !== undefined ? { value: holding as OpenCodeSettingValue } : {}) });
        }
      } else if (target.kind === 'value') {
        const sent = setting === 'model' ? openCodeSendableModel(target.value as OpenCodeModelRef, effective) : { pair: target.value, omitted: undefined };
        const differs = !sameOpenCodeSetting(setting, holding, sent.pair);
        if (sent.omitted && choice !== undefined) {
          if (kind === 'select' && job.selected?.key === OPENCODE_VARIANT_CONFIGURATION_KEY) {
            if (job.selected.reselected) return { writes: [], intent: new Map(), unapplied: [], complete: false, unchanged: true };
            throw new OpenCodeSessionSettingsError('opencode_variant_not_offered');
          }
          job.omitted?.({ ...sent.omitted, origin: 'choice' });
        } else if (sent.omitted) {
          // A job whose request ends the model's choice begins the interval its put-back belongs to.
          const interval = returns + (requests.has(setting) && state.choice !== undefined ? 1 : 0);
          job.omitted?.({ ...sent.omitted, origin: restores(kind, job) || differs ? 'restore' : 'reassert', interval });
        }
        if (differs) writes.push({ setting, value: sent.pair });
      }
    }
    return { writes, intent, unapplied, complete };
  }

  /**
   * One job: OpenCode's report settles every setting, the plan's writes go out in order, and OpenCode's report after them
   * says which it holds. A write refused before effect, or never sent, ends the job (close goes on with the other
   * setting); one whose answer says nothing (a reset, a `5xx`) is decided by that report.
   */
  async function run(kind: Kind, job: OpenCodeSettingsJob, selections?: OpenCodeSessionSelections): Promise<Ran> {
    const current = await read(job);
    for (const setting of SETTINGS) settleOpenCodeSetting(setting, states[setting], current[setting]);
    /** A report not read decides nothing, but a lost server ends the job, to run again on the server reached again. */
    const unread = (error: unknown): undefined => {
      if (job.gone?.(error)) throw error;
      return undefined;
    };
    // Once close begins, only its own restore is written: a job it overtook is abandoned, written or not.
    if (book.closing() && kind !== 'close') throw abandoned(kind);
    const planned = plan(kind, current, job, selections);
    // A selection that cannot be applied whole is not applied at all.
    if (planned.unchanged || (kind === 'select' && planned.unapplied.length > 0)) return { outcome: 'reported', plan: planned, unheld: [] };
    const known = { ...current } as Record<OpenCodeSetting, unknown>;
    // OpenCode's report settles what it answered, even after a stop: a stop ends what is not yet sent, never a settlement.
    // Close's own reports stay within its deadline.
    const settling: OpenCodeSettingsJob = kind === 'close' ? job : { client: job.client, effective: job.effective, owner: job.owner };
    const answered = new Map<OpenCodeSetting, OpenCodeSettingValue>();
    const attempted = new Map<OpenCodeSetting, OpenCodeSettingValue>();
    /** Settings OpenCode's report could not confirm the provider still owns just before their restore: never written. */
    const unowned: OpenCodeSetting[] = [];
    const unconfirmed = new Set<OpenCodeSetting>();
    let written = 0;
    for (const [index, { setting, value }] of planned.writes.entries()) {
      if (book.closing() && kind !== 'close') throw abandoned(kind);
      if (index > 0 && (kind === 'close' || kind === 'restore') && planned.writes[index - 1]!.setting !== setting) {
        // Read again just before a later restore: a value another client set meanwhile stays theirs, and one the
        // provider cannot confirm is still its own is not written, but reported not restored.
        const now = await read(job).catch(unread);
        if (!now) {
          unowned.push(setting);
          continue;
        }
        settleOpenCodeSetting(setting, states[setting], now[setting]);
        if (states[setting].ours === undefined || sameOpenCodeSetting(setting, now[setting], value)) continue;
        known[setting] = now[setting];
      }
      attempted.set(setting, value);
      written += 1;
      // What OpenCode then reports settles a write it gave no answer to (`transport/client.ts`): the ledger keeps it till then.
      const decision = Promise.withResolvers<void>();
      let settled: Promise<void> | undefined;
      let ambiguous = book.shared;
      try {
        await writeOpenCodeSetting({ client: job.client, path, ...(job.signal ? { signal: job.signal } : {}), setting, state: states[setting],
          owner: job.owner, current: known[setting], value, decided: decision.promise, exchanged: (write) => {
            const pending = outstanding[setting];
            ambiguous ||= [...pending.values()].some((earlier) => sameOpenCodeSetting(setting, earlier, value));
            pending.set(write, value);
            void write.then(() => pending.delete(write));
            latest[setting] = settled = write;
          }, superseded: () => book.warn?.('opencode_setting_write_superseded') });
        known[setting] = value;
        answered.set(setting, value);
      } catch (error) {
        if (job.gone?.(error)) throw error;
        if (unanswered(error) && states[setting].sent === value) {
          // Close reads until OpenCode decides; any other caller has its answer from one read-back, or at once if it
          // stopped waiting, while the read-back goes on and decides for the ledger.
          if (ambiguous) {
            // A peer or a still-owed write can have set this value. An unattributable read-back cannot settle the restore.
            if (kind === 'close' || kind === 'restore') {
              unconfirmed.add(setting);
              if (kind === 'restore') notice({ kind: 'unconfirmed', setting, value });
              continue;
            }
            delete states[setting].sent;
            return { outcome: 'unreported', plan: planned, unheld: [setting] };
          }
          const once = Promise.withResolvers<OpenCodeSessionState | undefined>();
          // Only what OpenCode then reports decides it; a read-back cut short (its client let go) leaves it owed.
          // OpenCode's report showing the write, however late, decides it: the provider holds that value again, so the
          // turn's end or close puts back what it found (review 34 A).
          const reported = undecided(settling, setting, value, settled, () => latest[setting] === settled, once.resolve).then((now) => {
            if (now) {
              decision.resolve();
              settleOpenCodeSetting(setting, states[setting], now[setting]);
            }
            return now;
          });
          void reported.catch(() => undefined);
          if (job.signal?.aborted) {
            if (kind === 'close') break;
            throw error;
          }
          const now = kind === 'close' ? await reported : await Promise.race([reported, once.promise]);
          if (now && sameOpenCodeSetting(setting, now[setting], value)) {
            settleOpenCodeSetting(setting, states[setting], now[setting]);
            known[setting] = value;
            answered.set(setting, value);
            continue;
          }
          if (kind === 'close') continue;
          break;
        }
        if (kind === 'close' && !job.signal?.aborted) continue;
        if (states[setting].sent !== value) throw error;
        // An answer that said nothing: OpenCode's report right after it decides whether the write holds.
        const now = await read(settling).catch(unread);
        if (!now || !sameOpenCodeSetting(setting, now[setting], value)) break;
        settleOpenCodeSetting(setting, states[setting], now[setting]);
        known[setting] = value;
        answered.set(setting, value);
      }
    }
    const accept = () => {
      for (const [setting, choice] of planned.intent) {
        if (choice !== undefined) states[setting].choice = choice;
        else if (states[setting].choice !== undefined) {
          if (setting === 'model') returns += 1;
          delete states[setting].choice;
        }
      }
    };
    if (attempted.size === 0) {
      if (unowned.length > 0) return { outcome: 'unreported', plan: planned, unheld: unowned };
      accept();
      return { outcome: 'reported', plan: planned, unheld: [] };
    }
    const after = await read(settling).catch(unread);
    if (!after) {
      // OpenCode answered these writes, which it applies before answering, so each holds as written until a report says
      // otherwise; one it did not answer stays possibly applied.
      for (const [setting, value] of answered) {
        settleOpenCodeSetting(setting, states[setting], value);
        notice({ kind: 'unconfirmed', setting, value });
      }
      if (answered.size === attempted.size) accept();
      return { outcome: unowned.length > 0 ? 'unreported' : 'unconfirmed', plan: planned, unheld: [...attempted.keys(), ...unowned] };
    }
    for (const setting of SETTINGS) {
      if (!unconfirmed.has(setting)) settleOpenCodeSetting(setting, states[setting], after[setting]);
    }
    const unheld = [...[...attempted].filter(([setting, value]) => !unconfirmed.has(setting)
      && !sameOpenCodeSetting(setting, after[setting], value)).map(([setting]) => setting), ...unowned];
    // A job an answer that said nothing ended left the rest of its plan unwritten: not applied whole.
    const unwritten = kind !== 'close' && kind !== 'restore' && written < planned.writes.length;
    if (unheld.length > 0 || unwritten) return { outcome: 'unreported', plan: planned, unheld };
    if (unconfirmed.size > 0) return { outcome: 'unconfirmed', plan: planned, unheld: [...unconfirmed] };
    // A value OpenCode now reports holding supersedes what an earlier write left unconfirmed for that setting.
    book.confirmed([...attempted.keys()]);
    accept();
    return { outcome: 'reported', plan: planned, unheld: [] };
  }

  return { run, read };
}
