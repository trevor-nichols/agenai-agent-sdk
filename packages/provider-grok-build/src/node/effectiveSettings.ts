// ------------------------------------------------------------------------------------------------
//                effectiveSettings.ts - Grok's own models, efforts and permission modes
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { displayText } from './displayText.js';

// ------------------------------------------------------------------------------------------------
//                Effective Settings
// ------------------------------------------------------------------------------------------------

export interface GrokBuildReasoningEffort {
  readonly effort: string;
  readonly label: string;
  readonly description?: string;
}

export interface GrokBuildModel {
  readonly model: string;
  readonly label: string;
  readonly description?: string;
  readonly contextWindowTokens?: number;
  /** The effort Grok applies to this model unless one is chosen. */
  readonly defaultReasoningEffort?: string;
  /** The effort of the first menu row Grok flags as the model's default. */
  readonly markedDefaultReasoningEffort?: string;
  readonly reasoningEfforts: readonly GrokBuildReasoningEffort[];
  /** Whether `reasoningEfforts` is Grok's whole menu for the model, each effort selectable by its own id. */
  readonly reasoningEffortsComplete: boolean;
}

export interface GrokBuildEffectiveSettings {
  /** Grok's own model: the member's Grok configuration, else Grok's default. */
  readonly currentModel?: string;
  /** The installed Grok's own model list, in its order. */
  readonly models: readonly GrokBuildModel[];
  /** `--permission-mode` values advertised by the installed Grok. */
  readonly permissionModes: readonly string[];
  /** Whether the installed Grok's initialize advertised `promptCapabilities.image`. */
  readonly imageInput?: boolean;
}

const OPTION_ID = /^[^\s\p{Cc}](?:[^\p{Cc}]{0,158}[^\s\p{Cc}])?$/u;
const MODELS_MAX_LENGTH = 100;

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : {};
}

export function grokBuildOptionId(value: unknown): string | undefined {
  return typeof value === 'string' && OPTION_ID.test(value) ? value : undefined;
}

type GrokBuildEffortMenu = Pick<GrokBuildModel, 'markedDefaultReasoningEffort' | 'reasoningEfforts' | 'reasoningEffortsComplete'>;

/**
 * Grok sends the support flag only when true and the list only when non-empty, so a model with neither
 * has no efforts. Otherwise the menu is complete when the flag is true and the list holds only rows with
 * a valid, unrepeated `value` and an `id` that is absent or equal to it, the selector Grok resolves.
 */
function reasoningEfforts(meta: Readonly<Record<string, unknown>>): GrokBuildEffortMenu {
  if (meta.supportsReasoningEffort !== true || !Array.isArray(meta.reasoningEfforts)) {
    const unsupported = meta.supportsReasoningEffort === undefined && meta.reasoningEfforts === undefined;
    return { reasoningEfforts: Object.freeze([]), reasoningEffortsComplete: unsupported };
  }
  const flagged = record(meta.reasoningEfforts.find((entry) => record(entry).default === true));
  const marked = grokBuildOptionId(flagged.value) ?? grokBuildOptionId(flagged.id);
  const seen = new Set<string>();
  let complete = meta.reasoningEfforts.length > 0;
  const efforts = meta.reasoningEfforts.flatMap((entry) => {
    const option = record(entry);
    const value = grokBuildOptionId(option.value);
    const effort = value ?? grokBuildOptionId(option.id);
    complete &&= value !== undefined && !seen.has(value) && (option.id === undefined || option.id === value);
    if (effort === undefined || seen.has(effort)) return [];
    seen.add(effort);
    const description = displayText(option.description, 'reasoningEffort.description');
    const label = displayText(typeof option.label === 'string' ? option.label : effort,
      'reasoningEffort.label');
    return [{ effort, label: label ?? 'Grok reasoning effort', ...(description === undefined ? {} : { description }) }];
  });
  return {
    ...(marked === undefined ? {} : { markedDefaultReasoningEffort: marked }),
    reasoningEfforts: Object.freeze(efforts),
    reasoningEffortsComplete: complete,
  };
}

/** ACP `modelState` (initialize `_meta`, `session/new` `models`, `_x.ai/models/update`). */
export function grokBuildModelState(value: unknown): Pick<GrokBuildEffectiveSettings, 'currentModel' | 'models'> {
  const state = record(value);
  const seen = new Set<string>();
  const models = (Array.isArray(state.availableModels) ? state.availableModels : []).flatMap((entry) => {
    const model = record(entry);
    const id = grokBuildOptionId(model.modelId);
    if (id === undefined || seen.has(id) || seen.size >= MODELS_MAX_LENGTH) return [];
    seen.add(id);
    const meta = record(model._meta);
    const menu = reasoningEfforts(meta);
    const defaultEffort = grokBuildOptionId(meta.reasoningEffort);
    const description = displayText(model.description, 'model.description');
    const window = meta.totalContextTokens;
    return [Object.freeze({
      model: id,
      label: displayText(typeof model.name === 'string' ? model.name : id, 'model.label') ?? 'Grok model',
      ...(description === undefined ? {} : { description }),
      ...(Number.isSafeInteger(window) && Number(window) > 0 ? { contextWindowTokens: Number(window) } : {}),
      ...(defaultEffort !== undefined && menu.reasoningEfforts.some((effort) => effort.effort === defaultEffort)
        ? { defaultReasoningEffort: defaultEffort } : {}),
      ...menu,
    })];
  });
  const currentModel = grokBuildOptionId(state.currentModelId);
  return Object.freeze({ ...(currentModel === undefined ? {} : { currentModel }), models: Object.freeze(models) });
}

/** A missing list leaves process evidence in place; an empty list replaces it. */
export function grokBuildModelList(value: unknown): readonly GrokBuildModel[] | undefined {
  return Array.isArray(record(value).availableModels) ? grokBuildModelState(value).models : undefined;
}

/** `grok --help` lists `--permission-mode <MODE> ... [possible values: default, auto, ...]`. */
export function grokBuildPermissionModesFromHelp(help: string | null): readonly string[] {
  const listed = help?.match(/--permission-mode\b[\s\S]*?\[possible values:\s*([^\]]+)\]/u)?.[1];
  if (!listed) return Object.freeze([]);
  return Object.freeze([...new Set(listed.split(',').map((value) => value.trim()))]
    .filter((value) => grokBuildOptionId(value) !== undefined));
}

let observations = 0;

/** Orders what Grok's processes report about themselves by when the provider received it; a later report has a larger number. */
export function nextGrokBuildObservationSequence(): number {
  observations += 1;
  return observations;
}

export function grokBuildListedModel(
  settings: Pick<GrokBuildEffectiveSettings, 'models'> | undefined,
  model: string | undefined,
): GrokBuildModel | undefined {
  return model === undefined ? undefined : settings?.models.find((candidate) => candidate.model === model);
}

// ------------------------------------------------------------------------------------------------
//                Settings Source
// ------------------------------------------------------------------------------------------------

const PROBE_INTERVAL_MS = 30_000;
const PROBE_MAX_INTERVAL_MS = 300_000;

export interface GrokBuildEffectiveSettingsSource {
  /** Readiness or a session already read the settings; recording them postpones the next probe. */
  readonly observe: (settings: GrokBuildEffectiveSettings) => void;
  readonly current: () => GrokBuildEffectiveSettings | undefined;
  /** Probes again only when due: every 30 seconds after a change, doubling to 5 minutes while unchanged. */
  readonly read: (signal: AbortSignal) => Promise<GrokBuildEffectiveSettings>;
}

export function createGrokBuildEffectiveSettingsSource(input: Readonly<{
  probe: (signal: AbortSignal) => Promise<GrokBuildEffectiveSettings>;
  now?: () => number;
}>): GrokBuildEffectiveSettingsSource {
  const now = input.now ?? Date.now;
  let latest: GrokBuildEffectiveSettings | undefined;
  let checkedAt = Number.NEGATIVE_INFINITY;
  let interval = PROBE_INTERVAL_MS;
  const record = (settings: GrokBuildEffectiveSettings) => {
    interval = latest !== undefined && isDeepStrictEqual(latest, settings)
      ? Math.min(interval * 2, PROBE_MAX_INTERVAL_MS)
      : PROBE_INTERVAL_MS;
    latest = settings;
    checkedAt = now();
  };
  return Object.freeze({
    observe: record,
    current: () => latest,
    async read(signal: AbortSignal) {
      signal.throwIfAborted();
      if (now() - checkedAt < interval) {
        if (latest) return latest;
        throw new Error('grok_build_effective_settings_unavailable');
      }
      try {
        record(await input.probe(signal));
      } catch (error) {
        signal.throwIfAborted();
        checkedAt = now();
        interval = Math.min(interval * 2, PROBE_MAX_INTERVAL_MS);
        if (!latest) throw error;
      }
      return latest!;
    },
  });
}
