// ------------------------------------------------------------------------------------------------
//                effectiveSettings.ts - Codex's own settings and models from config/read and model/list
// ------------------------------------------------------------------------------------------------

import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { CODEX_RAW_DISPLAY, retainCodexNativeText, withCodexDisplay, type CodexDisplay } from './displayText.js';
import type { CodexPermissionProfileList } from './permissionProfileList.js';
import { codexRecord, codexString, type CodexJsonObject, type CodexJsonValue } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Effective Settings
// ------------------------------------------------------------------------------------------------

export type CodexConfigurationKey =
  | 'approval_policy'
  | 'approvals_reviewer'
  | 'model'
  | 'permission_profile'
  | 'reasoning_effort'
  | 'sandbox_mode';

/** Ids are what Codex is sent; labels are what a member sees, read through the display policy with the settings. */
export interface CodexReasoningEffort {
  readonly effort: string;
  readonly label: string;
  readonly defaultLabel: string;
  readonly description?: string;
}

export interface CodexModel {
  readonly model: string;
  readonly label: string;
  readonly defaultLabel: string;
  readonly description?: string;
  readonly isDefault: boolean;
  readonly defaultReasoningEffort?: CodexReasoningEffort;
  readonly reasoningEfforts: readonly CodexReasoningEffort[];
  readonly reasoningEffortsComplete: boolean;
}

/** A named permissions profile Codex allows selecting; `id` is what Codex is sent. */
export interface CodexPermissionProfile {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

/** A `granular` approval policy is an object; every other configured value is a string. */
export type CodexConfiguredValue = string | CodexJsonObject;

export interface CodexEffectiveSettings {
  /** The installed Codex's own model list, in its order. */
  readonly models: readonly CodexModel[];
  /**
   * The profiles Codex lists as allowed, in its order; `unoffered` when the running Codex has no
   * `permissionProfile/list`; absent when it refused the list or was not asked.
   */
  readonly permissionProfiles?: readonly CodexPermissionProfile[] | 'unoffered';
  /** Values the member's layered configuration sets for the workspace; an unset key is absent. */
  readonly configured: Readonly<Partial<Record<CodexConfigurationKey, CodexConfiguredValue>>>;
  /** Each configured value's wording for the bounded Codex default label. */
  readonly configuredLabels: Readonly<Partial<Record<CodexConfigurationKey, string>>>;
  /** Codex's `log_dir` when its configuration sets one; diagnostics point at it. */
  readonly logDirectory?: string;
}

const OPTION_ID = /^[^\s\p{Cc}](?:[^\p{Cc}]{0,158}[^\s\p{Cc}])?$/u;
const LABEL_MAX_LENGTH = 200;
const DESCRIPTION_MAX_LENGTH = 2_000;
const DEFAULT_LABEL_MAX_LENGTH = 150;
type LabelReader = (limit?: number) => string;
type OptionWording = Readonly<{ label: string; description?: string }>;
const optionWording = new WeakMap<OptionWording, { readonly label: LabelReader; readonly description?: () => string | undefined }>();
const settingsWording = new WeakMap<CodexEffectiveSettings, {
  readonly display: CodexDisplay;
  readonly configured: Partial<Record<CodexConfigurationKey, LabelReader>>;
}>();

/** Credentials already considered by the fitter for this settings snapshot's labels and descriptions. */
export function codexSettingsWordingEpoch(settings: CodexEffectiveSettings): readonly string[] | undefined {
  return settingsWording.get(settings)?.display.credentials?.values();
}

export function codexOptionId(value: unknown): string | undefined {
  const text = codexString(value);
  return text !== undefined && OPTION_ID.test(text) ? text : undefined;
}

function labelReader(id: string, nativeName?: unknown): LabelReader {
  const title = retainCodexNativeText(nativeName === id ? undefined : nativeName, { role: 'text', maxLength: LABEL_MAX_LENGTH, canonical: true });
  const fallback = retainCodexNativeText(id, { role: 'label', maxLength: LABEL_MAX_LENGTH, canonical: true }, 'structural');
  return (limit) => title?.(limit) ?? fallback?.(limit) ?? '[REDACTED]';
}

function withWording<T extends object>(identity: T, label: LabelReader, nativeDescription?: unknown) {
  const description = retainCodexNativeText(nativeDescription, { role: 'text', maxLength: DESCRIPTION_MAX_LENGTH, canonical: true });
  const text = description?.();
  const option = { ...identity, label: label(), ...(text === undefined ? {} : { description: text }) };
  optionWording.set(option, { label, description });
  return option;
}

export function codexListedOptionWording(option: OptionWording): OptionWording {
  const source = optionWording.get(option);
  const description = source ? source.description?.() : option.description;
  return { label: source?.label() ?? option.label, ...(description === undefined ? {} : { description }) };
}

export function codexOptionDefaultLabel(option: OptionWording & { readonly defaultLabel: string }): string {
  return optionWording.get(option)?.label(DEFAULT_LABEL_MAX_LENGTH) ?? option.defaultLabel;
}

export function codexConfiguredDefaultLabel(settings: CodexEffectiveSettings, key: CodexConfigurationKey): string | undefined {
  return settingsWording.get(settings)?.configured[key]?.(DEFAULT_LABEL_MAX_LENGTH) ?? settings.configuredLabels[key];
}

function effort(id: string, description?: unknown): CodexReasoningEffort {
  const label = labelReader(id);
  return withWording({ effort: id, defaultLabel: label(DEFAULT_LABEL_MAX_LENGTH) }, label, description);
}

/** An approval policy in each form Codex accepts and reports: a named policy, or its `granular` object. */
export function codexApprovalPolicyValue(value: unknown): CodexConfiguredValue | undefined {
  if (typeof value === 'string') return codexOptionId(value);
  const record = codexRecord(value);
  return Object.hasOwn(record, 'granular') ? record : undefined;
}

function reasoningEfforts(value: unknown): readonly CodexReasoningEffort[] {
  const seen = new Set<string>();
  return (Array.isArray(value) ? value : []).flatMap((entry) => {
    const option = codexRecord(entry);
    const id = codexOptionId(option.reasoningEffort);
    if (id === undefined || seen.has(id)) return [];
    seen.add(id);
    return [effort(id, option.description)];
  });
}

function listedModels(modelList: CodexJsonValue): readonly CodexModel[] {
  const data = codexRecord(modelList).data;
  const seen = new Set<string>();
  return (Array.isArray(data) ? data : []).flatMap((entry) => {
    const model = codexRecord(entry);
    const id = codexOptionId(model.model) ?? codexOptionId(model.id);
    if (id === undefined || seen.has(id)) return [];
    seen.add(id);
    const menu = model.supportedReasoningEfforts;
    const efforts = reasoningEfforts(menu);
    const defaultId = codexOptionId(model.defaultReasoningEffort);
    const defaultReasoningEffort = defaultId === undefined ? undefined
      : efforts.find((listed) => listed.effort === defaultId) ?? effort(defaultId);
    const label = labelReader(id, model.displayName);
    return [withWording({
      model: id,
      defaultLabel: label(DEFAULT_LABEL_MAX_LENGTH),
      isDefault: model.isDefault === true,
      ...(defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort }),
      reasoningEfforts: efforts,
      reasoningEffortsComplete: Array.isArray(menu) && menu.length === efforts.length,
    }, label, model.description)];
  });
}

/** A profile whose `allowed` is not `true` cannot be selected, so it is not offered. */
function allowedPermissionProfiles(list: CodexPermissionProfileList | undefined): CodexEffectiveSettings['permissionProfiles'] {
  if (list === undefined || list === 'refused') return undefined;
  if (list === 'unoffered') return list;
  const seen = new Set<string>();
  return Object.freeze(list.flatMap((entry) => {
    const profile = codexRecord(entry);
    const id = codexOptionId(profile.id);
    if (profile.allowed !== true || id === undefined || seen.has(id)) return [];
    seen.add(id);
    return [withWording({ id }, labelReader(id), profile.description)];
  }));
}

/**
 * `config/read` reports configured values only (unset keys are `null`); `model/list` names the models.
 * Codex applies `default_permissions` only when no configuration layer sets `sandbox_mode`.
 */
export function codexEffectiveSettings(
  configRead: CodexJsonValue,
  modelList: CodexJsonValue,
  permissionProfiles?: CodexPermissionProfileList,
  display: CodexDisplay = CODEX_RAW_DISPLAY,
): CodexEffectiveSettings {
  return withCodexDisplay(display, () => readEffectiveSettings(configRead, modelList, permissionProfiles, display));
}

function readEffectiveSettings(
  configRead: CodexJsonValue, modelList: CodexJsonValue, permissionProfiles: CodexPermissionProfileList | undefined, display: CodexDisplay,
): CodexEffectiveSettings {
  const config = codexRecord(codexRecord(configRead).config);
  const configured: Partial<Record<CodexConfigurationKey, CodexConfiguredValue | undefined>> = {
    approval_policy: codexApprovalPolicyValue(config.approval_policy),
    approvals_reviewer: codexOptionId(config.approvals_reviewer),
    model: codexOptionId(config.model),
    permission_profile: config.sandbox_mode == null ? codexOptionId(config.default_permissions) : undefined,
    reasoning_effort: codexOptionId(config.model_reasoning_effort),
    sandbox_mode: codexOptionId(config.sandbox_mode),
  };
  const logDirectory = codexString(config.log_dir);
  const set = Object.entries(configured)
    .filter((entry): entry is [CodexConfigurationKey, CodexConfiguredValue] => entry[1] !== undefined);
  const configuredWording = Object.fromEntries(set.flatMap(([key, value]) =>
    typeof value === 'string' ? [[key, labelReader(value)]] as const : []));
  const profiles = allowedPermissionProfiles(permissionProfiles);
  const settings = Object.freeze({
    models: Object.freeze(listedModels(modelList)),
    ...(profiles === undefined ? {} : { permissionProfiles: profiles }),
    configured: Object.freeze(Object.fromEntries(set)),
    configuredLabels: Object.freeze(Object.fromEntries(Object.entries(configuredWording).map(([key, read]) =>
      [key, read(DEFAULT_LABEL_MAX_LENGTH)]))),
    ...(logDirectory !== undefined && isAbsolute(logDirectory) ? { logDirectory } : {}),
  });
  settingsWording.set(settings, { display, configured: configuredWording });
  return settings;
}

export function codexDefaultModel(settings: CodexEffectiveSettings | undefined): CodexModel | undefined {
  return settings?.models.find((model) => model.isDefault);
}

export function codexListedModel(settings: CodexEffectiveSettings | undefined, model: string | undefined): CodexModel | undefined {
  return model === undefined ? undefined : settings?.models.find((candidate) => candidate.model === model);
}

// ------------------------------------------------------------------------------------------------
//                Settings Source
// ------------------------------------------------------------------------------------------------

const PROBE_INTERVAL_MS = 30_000;
const PROBE_MAX_INTERVAL_MS = 300_000;

export interface CodexEffectiveSettingsSource {
  /** Readiness already read the settings; recording them postpones the next probe. */
  readonly observe: (settings: CodexEffectiveSettings) => void;
  readonly current: () => CodexEffectiveSettings | undefined;
  /** Probes again only when due: every 30 seconds after a change, doubling to 5 minutes while unchanged. */
  readonly read: (signal: AbortSignal) => Promise<CodexEffectiveSettings>;
  /** The account changed (Codex lists different models per account); the next read probes again. */
  readonly invalidate: () => void;
}

export function createCodexEffectiveSettingsSource(input: Readonly<{
  probe: (signal: AbortSignal) => Promise<CodexEffectiveSettings>;
  now?: () => number;
}>): CodexEffectiveSettingsSource {
  const now = input.now ?? Date.now;
  let latest: CodexEffectiveSettings | undefined;
  let checkedAt = Number.NEGATIVE_INFINITY;
  let interval = PROBE_INTERVAL_MS;
  /** Taken anew by `invalidate`, so a probe of the previous account leaves nothing behind. */
  let account = 0;
  const record = (settings: CodexEffectiveSettings) => {
    interval = latest !== undefined && isDeepStrictEqual(latest, settings)
      ? Math.min(interval * 2, PROBE_MAX_INTERVAL_MS)
      : PROBE_INTERVAL_MS;
    latest = settings;
    checkedAt = now();
  };
  return Object.freeze({
    observe: record,
    current: () => latest,
    invalidate() {
      account += 1;
      checkedAt = Number.NEGATIVE_INFINITY;
      interval = PROBE_INTERVAL_MS;
    },
    async read(signal: AbortSignal) {
      signal.throwIfAborted();
      if (now() - checkedAt < interval) {
        if (latest) return latest;
        throw new Error('codex_effective_settings_unavailable');
      }
      const probed = account;
      try {
        const settings = await input.probe(signal);
        if (probed !== account) return settings;
        record(settings);
      } catch (error) {
        signal.throwIfAborted();
        if (probed !== account) throw error;
        checkedAt = now();
        interval = Math.min(interval * 2, PROBE_MAX_INTERVAL_MS);
        if (!latest) throw error;
      }
      return latest!;
    },
  });
}
