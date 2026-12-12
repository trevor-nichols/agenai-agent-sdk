// ------------------------------------------------------------------------------------------------
//                sessionSettings.ts - One controller per session for OpenCode's agent and model: every write in order, close last
// ------------------------------------------------------------------------------------------------

import type { AgentTurnInteractionMode } from '@agen-ai/agent-protocol';

import type { OpenCodeSessionSelections } from './configurationCatalog.js';
import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';
import type { OpenCodeWriteOwner } from './joinedCalls.js';
import { openCodeWriteRefused, type OpenCodeSetting, type OpenCodeSettingState } from './settingOwnership.js';
import { OPENCODE_SETTING_UNCONFIRMED, openCodeSettingNoticeCode, type OpenCodeSettingNotice } from './settingReports.js';
import { createOpenCodeSettingsJobs, OpenCodeSessionSettingsError, SETTINGS, type OpenCodeSettingsJob } from './settingsJobs.js';
import type { OpenCodeHttpClient } from './transport/client.js';
import { createOpenCodeOmissionSlots, type OpenCodeOmissionSlot, type OpenCodeVariantOmission } from './variantOmissions.js';
import { within } from './within.js';

export { OpenCodeSessionSettingsError, type OpenCodeSettingsJob } from './settingsJobs.js';

/** Close could not confirm OpenCode holds again what the provider found: a restore OpenCode ignored, refused or never answered. */
export const OPENCODE_SETTINGS_NOT_RESTORED = 'opencode_settings_not_restored';
/** A restore close left unconfirmed at its deadline that OpenCode then answered: the session's settings are back. */
export const OPENCODE_SETTINGS_RESTORED_LATE = 'opencode_settings_restored_late';
/**
 * What OpenCode's report after close's put-back says: held as found; not; not read after an answered write; nothing to
 * put back; or a value of the provider's OpenCode still holds, which close could not put back (OpenCode's own default
 * unknown, or what it found unreadable), its notice the outcome, or a model put back without the variant its list no
 * longer offers.
 */
export type OpenCodeCloseOutcome = 'reported' | 'unreported' | 'unconfirmed' | 'unchanged' | 'kept';

/**
 * A selection whose write OpenCode answered and refused, with its status and error tag, as a failed result: OpenCode
 * holds what it held, so the session stays usable. Undefined for any other failure, a read's included, whose outcome
 * OpenCode never told.
 */
export function openCodeRefusedSelection(error: unknown) {
  if (!openCodeWriteRefused(error)) return undefined;
  const { status, sourceTag } = error.diagnostics;
  return { status: 'failed' as const, error: { code: error.reasonCode, category: 'provider' as const, recovery: { kind: 'none' as const },
    message: `OpenCode refused the selected setting (HTTP ${status}${sourceTag ? `, ${sourceTag}` : ''}); the session keeps its previous configuration.` } };
}

/** The one writer of a session's agent and model; every entry point queues behind the one before it, and close comes last. */
export interface OpenCodeSessionSettings {
  /** A turn's start: the member's intent, a request not yet accepted, and for a plan turn plan mode's agent. Resolves with what the turn tells. */
  readonly beginTurn: (job: OpenCodeSettingsJob & { readonly interactionMode: AgentTurnInteractionMode }) => Promise<readonly OpenCodeSettingNotice[]>;
  /**
   * A plan turn's end: what the plan turn switched for plan mode goes back, only while the provider still holds it;
   * `restored` false when OpenCode did not report it.
   */
  readonly endPlanTurn: (job: OpenCodeSettingsJob) => Promise<Readonly<{ restored: boolean; notices: readonly OpenCodeSettingNotice[] }>>;
  /**
   * A selection, intent only once OpenCode accepted it: resolves with the settings it could not apply; a refusal changes
   * nothing, and one close overtakes is abandoned (`opencode_session_closed`).
   */
  readonly select: (job: OpenCodeSettingsJob & { readonly selections: OpenCodeSessionSelections }) => Promise<readonly OpenCodeSetting[]>;
  /**
   * Close: every value of the provider's goes back to what it found, after every write queued before, and none after.
   * One it keeps (OpenCode's own unknown, or what it found unreadable), and one OpenCode did not confirm holding again,
   * is reported, having no turn to tell. `effective` is read once the client is in hand: the catalogs as close read them.
   * A failure `gone` names (close's server lost) ends the job, which runs again on the next `client`, until `client`
   * gives up (close's deadline). Resolves with OpenCode's report after the put-back (`unchanged`: nothing to put back).
   */
  readonly close: (job: Readonly<{ client: () => Promise<Pick<OpenCodeHttpClient, 'request'>>; effective: () => OpenCodeEffectiveSettings | undefined;
    owner: OpenCodeWriteOwner; report?: (reasonCode: string) => void; gone?: (error: unknown) => boolean;
    omitted?: (omission: OpenCodeVariantOmission) => void }>) => Promise<OpenCodeCloseOutcome>;
  /** Whether the session holds a value of the provider's, or may (an unreported write). */
  readonly holdsChanges: () => boolean;
  /** A public operation's own slot for the variants its jobs leave out (`job.omitted`). */
  readonly omissions: () => OpenCodeOmissionSlot;
}

export function createOpenCodeSessionSettings(input: Readonly<{ nativeSessionId: string; selections: OpenCodeSessionSelections; attached?: boolean; warn?: (reasonCode: string) => void }>): OpenCodeSessionSettings {
  const states: Record<OpenCodeSetting, OpenCodeSettingState> = { agent: {}, model: {} };
  /** The configuration's selections OpenCode has not yet accepted, taken by the next turn. */
  let pending: OpenCodeSessionSelections | undefined = input.selections;
  const notices: OpenCodeSettingNotice[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  let closing = false;
  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    const run = queue.then(job);
    queue = run.catch(() => undefined);
    return run;
  };
  const notice = (entry: OpenCodeSettingNotice) => {
    const index = notices.findIndex(({ kind, setting }) => kind === entry.kind && setting === entry.setting);
    if (index >= 0) notices.splice(index, 1);
    notices.push(entry);
  };
  const take = (kinds: readonly OpenCodeSettingNotice['kind'][]) => {
    const taken = notices.filter(({ kind }) => kinds.includes(kind));
    notices.splice(0, notices.length, ...notices.filter(({ kind }) => !kinds.includes(kind)));
    return taken;
  };
  const { run } = createOpenCodeSettingsJobs(input.nativeSessionId, { states, notice, shared: input.attached === true, ...(input.warn ? { warn: input.warn } : {}), closing: () => closing,
    confirmed: (settings) => notices.splice(0, notices.length, ...notices.filter((entry) => entry.kind !== 'unconfirmed' || !settings.includes(entry.setting))) });
  const holdsChanges = () => SETTINGS.some((setting) => states[setting].ours !== undefined || states[setting].sent !== undefined);
  const closed = () => new DOMException('The OpenCode session closed.', 'AbortError');
  return Object.freeze<OpenCodeSessionSettings>({
    beginTurn(job) {
      if (closing) return Promise.reject(closed());
      return enqueue(async () => {
        const { outcome, plan: planned } = await run(job.interactionMode === 'plan' ? 'plan' : 'turn', job, pending);
        if (outcome === 'unreported') throw new OpenCodeSessionSettingsError('opencode_configuration_not_applied');
        if (planned.complete) pending = undefined;
        return [...planned.unapplied.map((setting) => ({ kind: 'unapplied' as const, setting })), ...take(['unconfirmed', 'unrestored', 'unreadable'])];
      });
    },
    endPlanTurn(job) {
      // After close began the putting back is close's: a plan turn's end writes nothing.
      if (closing) return Promise.resolve({ restored: true, notices: [] });
      return enqueue(async () => {
        if (closing) return { restored: true, notices: [] };
        // A restore reconciles what was sent and never sends a pending selection: the next turn's own requests carry it.
        const restored = await run('restore', job).then(({ outcome }) => outcome === 'reported', () => false);
        return { restored, notices: take(['unconfirmed', 'unrestored', 'unreadable']) };
      });
    },
    select(job) {
      if (closing) return Promise.reject(closed());
      const work = enqueue(async () => {
        const { outcome, plan: planned } = await run('select', job, job.selections);
        if (outcome === 'unreported') throw new OpenCodeSessionSettingsError('opencode_configuration_not_applied');
        if (planned.unapplied.length === 0 && !planned.unchanged) pending = undefined;
        return planned.unapplied;
      });
      // Its caller's abort ends only the caller's wait: the job, and what OpenCode reports of a write it sent, go on in order.
      return job.signal ? within(work, job.signal) : work;
    },
    close(job) {
      closing = true;
      return enqueue(async (): Promise<OpenCodeCloseOutcome> => {
        if (!holdsChanges()) return 'unchanged';
        let outcome: Awaited<ReturnType<typeof run>>['outcome'];
        let partial = false;
        const omitted = (omission: OpenCodeVariantOmission) => {
          partial ||= omission.origin !== 'choice';
          job.omitted?.(omission);
        };
        for (;;) {
          const client = await job.client();
          partial = false;
          try {
            ({ outcome } = await run('close', { client, effective: job.effective(), owner: job.owner, omitted, ...(job.gone ? { gone: job.gone } : {}) }));
            break;
          } catch (error) {
            if (!job.gone?.(error)) throw error;
          }
        }
        const kept = take(['unrestored', 'unreadable']);
        for (const entry of kept) job.report?.(openCodeSettingNoticeCode(entry));
        if (outcome === 'unreported') job.report?.(OPENCODE_SETTINGS_NOT_RESTORED);
        if (outcome === 'unconfirmed') job.report?.(OPENCODE_SETTING_UNCONFIRMED.code);
        return outcome === 'reported' && (kept.length > 0 || partial) ? 'kept' : outcome;
      });
    },
    holdsChanges,
    omissions: createOpenCodeOmissionSlots(),
  });
}
