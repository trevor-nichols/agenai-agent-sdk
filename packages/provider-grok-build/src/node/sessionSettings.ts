// ------------------------------------------------------------------------------------------------
//                sessionSettings.ts - Member selections and Grok's own values on a Grok session
// ------------------------------------------------------------------------------------------------

import { AcpRemoteError, type AcpClient } from '@agen-ai/acp-transport';
import type { AgentError, AgentSessionConfiguration } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { grokBuildConfigurationReport, recordGrokBuildValue, type GrokBuildConfigurationReport, type GrokBuildSessionState } from './sessionState.js';
import { displayText } from './displayText.js';
import {
  GROK_BUILD_MODEL_CONFIGURATION_KEY,
  GROK_BUILD_PERMISSION_MODE_CONFIGURATION_KEY,
  GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY,
  grokBuildSelectedValue,
  grokBuildSessionSelections,
} from './configurationCatalog.js';
import { GROK_BUILD_REQUEST_TIMEOUT_MS } from './constants.js';
import { grokBuildListedModel, type GrokBuildEffectiveSettings, type GrokBuildModel } from './effectiveSettings.js';
import { recordGrokBuildEffortOmission, type GrokBuildEffortOmission, type GrokBuildEffortOmissionCandidate,
  type GrokBuildEffortOmissions } from './effortOmissions.js';
import { createGrokBuildRuntimeEvent, grokBuildProviderRefs } from './mapperEvent.js';
import { containsGrokBuildSensitiveText } from './mapperPayloads.js';
import type { GrokBuildTurnMappingContext } from './mapperTypes.js';
import { grokBuildRemoteFailure, grokBuildRemoteRejectedBeforeEffect } from './turnErrors.js';

/** Real values a member chose; an absent field leaves the setting to Grok. */
export interface GrokBuildSessionSettings {
  readonly permissionMode?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
}

export interface GrokBuildSelectedEffort {
  readonly value: string;
  readonly kind: 'changed' | 'reselected';
}

export interface GrokBuildSettingsSelection {
  readonly selectedEffort?: GrokBuildSelectedEffort;
  readonly omissions: GrokBuildEffortOmission[];
}

type SessionSetting = 'model' | 'effort';
const SETTINGS = ['model', 'effort'] as const;

/** A setting at Grok default that keeps a chosen value, because The provider cannot send Grok's own one back. */
export interface GrokBuildUnrestoredSetting {
  readonly setting: SessionSetting;
  readonly kept: string;
}

/**
 * Per provider session, across Grok processes: what Grok reported for the session before the provider first
 * sent a member's value, and which settings the provider has changed. Grok default restores only those.
 */
export interface GrokBuildSessionSettingsMemory {
  readonly native: Partial<Record<SessionSetting, string>>;
  readonly overridden: Set<SessionSetting>;
  /** A loaded session first reported the member's choice: an earlier provider session sent it, so it is not Grok's own. */
  readonly inherited: Set<SessionSetting>;
  /** Already reported as unrestored since the member last chose a value. */
  readonly reported: Set<SessionSetting>;
  readonly unrestored: GrokBuildUnrestoredSetting[];
  readonly effortOmissions: GrokBuildEffortOmissions;
}

export function createGrokBuildSessionSettingsMemory(): GrokBuildSessionSettingsMemory {
  return { native: {}, overridden: new Set(), inherited: new Set(), reported: new Set(), unrestored: [],
    effortOmissions: { choices: new Set(), restores: new Set(), pendingTurn: [] } };
}

const SETTING_NAMES: Readonly<Record<SessionSetting, string>> = Object.freeze({ model: 'model', effort: 'reasoning effort' });

export function* grokBuildUnrestoredSettingWarnings(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly occurredAt: string;
  readonly settings: readonly GrokBuildUnrestoredSetting[];
}): Iterable<AgentProviderOutput> {
  for (const { setting, kept } of input.settings) {
    const mapped = displayText(kept, 'setting.kept');
    const shown = containsGrokBuildSensitiveText(kept) ? undefined : mapped;
    yield createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'runtime.warning',
      providerRefs: grokBuildProviderRefs(input.context),
      payload: {
        code: 'grok_default_not_restored',
        message: `The provider cannot return this session's ${SETTING_NAMES[setting]} to Grok's own value, so the session keeps ${shown ?? `its current ${SETTING_NAMES[setting]}`} until another value is chosen.`,
      },
    });
  }
}

export class GrokBuildSessionSettingsError extends Error {
  constructor(readonly failure?: AgentError) {
    super('Grok did not apply the selected session setting.');
    this.name = 'GrokBuildSessionSettingsError';
  }

  get reasonCode() { return this.failure?.code ?? 'grok_build_configuration_not_applied'; }
}

export function assertGrokBuildPermissionMode(requested: string | undefined, reported: string | undefined): void {
  if (requested !== undefined && requested !== reported) throw new GrokBuildSessionSettingsError({
    code: 'grok_build_permission_mode_not_confirmed', category: 'provider', recovery: { kind: 'none' },
    message: 'Grok Build did not report the selected permission mode as active.',
  });
}

export class GrokBuildSessionSettingsUncertainError extends Error {
  constructor() {
    super('Grok could not confirm the previous session settings.');
    this.name = 'GrokBuildSessionSettingsUncertainError';
  }
}

export function grokBuildSessionSettings(configuration: AgentSessionConfiguration): GrokBuildSessionSettings {
  const selections = grokBuildSessionSelections(configuration);
  const permissionMode = grokBuildSelectedValue(selections, GROK_BUILD_PERMISSION_MODE_CONFIGURATION_KEY);
  const model = grokBuildSelectedValue(selections, GROK_BUILD_MODEL_CONFIGURATION_KEY);
  const reasoningEffort = grokBuildSelectedValue(selections, GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY);
  return Object.freeze({
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  });
}

/** A setting at Grok default that still holds a chosen value is reported once per return to Grok default. */
function recordUnrestored(
  memory: GrokBuildSessionSettingsMemory,
  chosen: Readonly<Record<SessionSetting, string | undefined>>,
  state: GrokBuildSessionState,
): void {
  for (const setting of SETTINGS) {
    if (chosen[setting] !== undefined) {
      memory.reported.delete(setting);
      // The session now holds the member's value, so an earlier return to Grok default no longer applies.
      for (let index = memory.unrestored.length - 1; index >= 0; index -= 1) {
        if (memory.unrestored[index]!.setting === setting) memory.unrestored.splice(index, 1);
      }
      continue;
    }
    const kept = state[setting];
    const own = !memory.inherited.has(setting) && kept === memory.native[setting];
    const chosenBefore = memory.overridden.has(setting) || memory.inherited.has(setting);
    if (kept === undefined || own || !chosenBefore || memory.reported.has(setting)) continue;
    memory.reported.add(setting);
    memory.unrestored.push({ setting, kept });
  }
}

/**
 * Grok must confirm each setter. The process menu filters effort writes without changing the selection or restore.
 * Grok default sends nothing, except to undo a value the provider sent: Grok keeps a chosen model and effort on
 * the session across processes, so the value Grok reported before that choice is sent back. When that
 * value is unknown or was itself an earlier choice, the session keeps a chosen value and the next turn says so.
 */
export async function applyGrokBuildSessionSettings(input: {
  readonly client: Pick<AcpClient, 'request'>;
  readonly providerThreadId: string;
  /** The session was loaded, so its reported values may be choices an earlier provider session sent. */
  readonly resumed: boolean;
  readonly own: Pick<GrokBuildEffectiveSettings, 'models'>;
  readonly processModels: () => readonly GrokBuildModel[] | undefined;
  readonly settings: GrokBuildSessionSettings;
  readonly memory: GrokBuildSessionSettingsMemory;
  readonly state: () => GrokBuildSessionState;
  readonly recordConfiguration: (report: GrokBuildConfigurationReport, replace: boolean) => void;
  readonly onProviderExecutionStarted?: () => void;
  readonly signal?: AbortSignal;
  readonly requestTimeoutMs?: number;
  readonly selectedEffort?: GrokBuildSelectedEffort;
  readonly omissions?: GrokBuildEffortOmission[];
}): Promise<void> {
  const { memory } = input;
  const previous = input.state();
  const chosen = { model: input.settings.model, effort: input.settings.reasoningEffort };
  const restore = (setting: SessionSetting) => (memory.overridden.has(setting) ? memory.native[setting] : undefined);
  const model = chosen.model ?? restore('model');
  const { selectedEffort } = input;
  const omissions = input.omissions ?? memory.effortOmissions.pendingTurn;
  const unofferedOn = (target: string | undefined, effort: string) => {
    const row = input.processModels()?.find((entry) => entry.model === target);
    return row?.reasoningEffortsComplete && !row.reasoningEfforts.some((option) => option.effort === effort) ? row.model : undefined;
  };
  const omit = (omission: GrokBuildEffortOmissionCandidate) => recordGrokBuildEffortOmission(memory.effortOmissions, omissions, omission);
  if (selectedEffort !== undefined) {
    const target = unofferedOn(model ?? previous.model, selectedEffort.value);
    if (target !== undefined) {
      if (selectedEffort.kind === 'changed') throw new GrokBuildSessionSettingsError({
        code: 'grok_build_effort_not_offered', category: 'provider', recovery: { kind: 'none' },
        message: 'Grok Build does not offer the selected reasoning effort for the target model.',
      });
      omit({ model: target, effort: selectedEffort.value, origin: 'choice' });
      return;
    }
  }
  for (const setting of SETTINGS) {
    const reported = previous[setting];
    if (!memory.overridden.has(setting) && memory.native[setting] === undefined && reported !== undefined) {
      memory.native[setting] = reported;
      if (input.resumed && chosen[setting] === reported) memory.inherited.add(setting);
    }
  }
  const send = async (setting: SessionSetting, value: string) => {
    const current = input.state();
    const before = current[setting];
    const selector = setting === 'model' ? 'modelConfigId' : 'effortConfigId';
    const configId = current[selector] ?? previous[selector] ?? (setting === 'model' ? 'model' : 'reasoning_effort');
    let confirmedInReply = false;
    await input.client.request(
      'session/set_config_option',
      { sessionId: input.providerThreadId, configId, value },
      {
        timeoutMs: input.requestTimeoutMs ?? GROK_BUILD_REQUEST_TIMEOUT_MS, signal: input.signal,
        onBeforeWrite() {
          input.signal?.throwIfAborted();
          input.onProviderExecutionStarted?.();
        },
        onResponseReceived(response) {
          if (response.kind !== 'result') return;
          const reported = grokBuildConfigurationReport(recordGrokBuildValue(response.result).configOptions);
          confirmedInReply = reported[setting] === value;
          input.recordConfiguration(reported, true);
        },
      },
    );
    // A newer model_changed can supersede the reply. Silence is not confirmation.
    return input.state()[setting] === value && (confirmedInReply || before !== value);
  };
  const attempted = new Set<SessionSetting>();
  const apply = async (setting: SessionSetting, value: string) => {
    attempted.add(setting);
    let rejection: AcpRemoteError | undefined;
    try { if (await send(setting, value)) return; }
    catch (error) {
      if (!(error instanceof AcpRemoteError)) throw error;
      rejection = error;
    }
    const failure = new GrokBuildSessionSettingsError(rejection && grokBuildRemoteFailure(rejection, 'grok-build.configuration'));
    if (rejection && grokBuildRemoteRejectedBeforeEffect(rejection)) {
      // The refused setter owns no change. Later native observations can be independent of it.
      attempted.delete(setting);
      if (attempted.size === 0) throw failure;
    }

    // Restoring the model can also change its supported effort, so restore it first and recheck effort afterwards.
    for (const affected of SETTINGS) {
      const prior = previous[affected];
      const current = input.state()[affected];
      if (!attempted.has(affected) && current === prior
        && !(affected === 'effort' && attempted.has('model') && prior !== undefined)) continue;
      if (prior === undefined) throw new GrokBuildSessionSettingsUncertainError();
      const target = affected === 'effort' ? unofferedOn(input.state().model, prior) : undefined;
      if (target !== undefined) {
        omit({ model: target, effort: prior, origin: 'compensation' });
        throw new GrokBuildSessionSettingsUncertainError();
      }
      if (!await send(affected, prior).catch(() => false)) throw new GrokBuildSessionSettingsUncertainError();
    }
    if (SETTINGS.some((setting) => input.state()[setting] !== previous[setting])) {
      throw new GrokBuildSessionSettingsUncertainError();
    }
    throw failure;
  };

  if (model !== undefined && model !== input.state().model) {
    await apply('model', model);
  }
  const chosenEffort = input.settings.reasoningEffort;
  const effort = chosenEffort ?? restore('effort');
  const listed = grokBuildListedModel(input.own, input.state().model);
  if (effort !== undefined && (chosenEffort !== undefined || listed?.reasoningEfforts.some((candidate) => candidate.effort === effort))) {
    const target = unofferedOn(input.state().model, effort);
    if (target !== undefined) omit({ model: target, effort, origin: chosenEffort === undefined ? 'restore' : 'choice' });
    else if (effort !== input.state().effort) await apply('effort', effort);
  }
  for (const setting of attempted) if (chosen[setting] !== undefined) memory.overridden.add(setting);
  recordUnrestored(memory, chosen, input.state());
}
