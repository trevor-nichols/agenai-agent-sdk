// ------------------------------------------------------------------------------------------------
//                variantOmissions.ts - A variant a model write leaves out, and how its public operation reports it (EP-20261205-001 D1, D2, D14) - Dependencies: configurationCatalog
// ------------------------------------------------------------------------------------------------

import type { AgentConfigurationCatalog } from '@agen-ai/agent-protocol';

import {
  OPENCODE_DEFAULT_OPTION_ID,
  OPENCODE_MODEL_CONFIGURATION_KEY,
  OPENCODE_VARIANT_CONFIGURATION_KEY,
  openCodeVariantMenu,
} from './configurationCatalog.js';
import { openCodeListedModel, type OpenCodeEffectiveSettings } from './effectiveSettings.js';
import { OPENCODE_DEFAULT_VARIANT, type OpenCodeModelRef } from './settingOwnership.js';
import type { OpenCodeSettingNotice } from './settingReports.js';

/**
 * A variant a write left out, `model` OpenCode's `provider/model`: the application's choice; a put-back of what the session
 * held by an operation that restores it (a plan turn's end, close, a selection of OpenCode default, or any write that puts
 * it back); or that put-back found already held by another write while the model follows OpenCode default (`reassert`).
 * `interval` counts the model's returns to OpenCode default, for a put-back.
 */
export type OpenCodeVariantOmission = Readonly<{ model: string; variant: string; origin: 'choice' | 'restore' | 'reassert'; interval?: number }>;

/**
 * The pair a model write carries: a concrete variant the model's known menu lacks is left out, OpenCode's `default` in its
 * place. The menu is that model's own row (both its ids the pair's) in this read, or the read's default-model row; unknown
 * when the model list went unread or answered no list, the row is absent, or its menu is incomplete or not offerable.
 */
export function openCodeSendableModel(pair: OpenCodeModelRef, effective: OpenCodeEffectiveSettings | undefined):
  Readonly<{ pair: OpenCodeModelRef; omitted?: Readonly<{ model: string; variant: string }> }> {
  const variant = pair.variant ?? OPENCODE_DEFAULT_VARIANT;
  const model = `${pair.providerID}/${pair.id}`;
  const row = effective?.unread?.includes('models') || effective?.modelsUnlisted ? undefined : openCodeListedModel(effective, model);
  const menu = row?.providerID === pair.providerID && row.id === pair.id ? openCodeVariantMenu(row) : undefined;
  if (variant === OPENCODE_DEFAULT_VARIANT || !menu || menu.some((id) => id === variant)) return { pair };
  return { pair: { ...pair, variant: OPENCODE_DEFAULT_VARIANT }, omitted: { model, variant } };
}

/** One public operation's omissions, from the moment its job decides each until the operation hands them to its caller. */
export interface OpenCodeOmissionSlot {
  readonly sink: (omission: OpenCodeVariantOmission) => void;
  /** What there may be to report: each omission the operation decided, none yet told by it. */
  readonly pending: () => readonly OpenCodeVariantOmission[];
  /**
   * The one decision, made as a warning reaches its caller, whether it does, and from then on told: a choice not yet told
   * in the session; a restore always; a re-assertion not yet told in its interval at OpenCode default.
   */
  readonly deliver: (omission: OpenCodeVariantOmission) => boolean;
  /** Each pending omission delivered now: for a result its caller receives whole. */
  readonly take: () => readonly OpenCodeVariantOmission[];
}

/** A session's slots, sharing what they told: the choices for the session's life, put-backs for the latest interval only. */
export function createOpenCodeOmissionSlots(): () => OpenCodeOmissionSlot {
  const choices = new Set<string>();
  let [interval, restored] = [0, new Set<string>()];
  const pairOf = ({ model, variant }: OpenCodeVariantOmission) => JSON.stringify([model, variant]);
  const told = (omission: OpenCodeVariantOmission) => (omission.origin === 'choice' ? choices.has(pairOf(omission))
    : omission.origin === 'reassert' && omission.interval === interval && restored.has(pairOf(omission)));
  const tell = (omission: OpenCodeVariantOmission) => {
    if (omission.origin === 'choice') return void choices.add(pairOf(omission));
    if ((omission.interval ?? 0) > interval) [interval, restored] = [omission.interval!, new Set()];
    if (omission.interval === interval) restored.add(pairOf(omission));
  };
  return () => {
    const decided = new Map<string, OpenCodeVariantOmission>();
    const keyOf = (omission: OpenCodeVariantOmission) => JSON.stringify([omission.origin, pairOf(omission), omission.interval]);
    const deliver = (omission: OpenCodeVariantOmission) => {
      decided.delete(keyOf(omission));
      if (told(omission)) return false;
      tell(omission);
      return true;
    };
    return Object.freeze({
      sink: (omission: OpenCodeVariantOmission) => { decided.set(keyOf(omission), omission); },
      pending: () => [...decided.values()],
      deliver,
      take: () => [...decided.values()].filter(deliver),
    });
  };
}

/** Each variant warning's decision, carried from where it is built to the one place its caller receives it. */
const DELIVERIES = new WeakMap<object, () => boolean>();

/** `output` warns of `omission`: it reaches its caller only if `slot` delivers that omission as it is handed over. */
export function openCodeOmissionWarning<T extends object>(output: T, slot: OpenCodeOmissionSlot, omission: OpenCodeVariantOmission): T {
  DELIVERIES.set(output, () => slot.deliver(omission));
  return output;
}

/** `published`, which is `output` as published again: the same warning, under the same decision. */
export function openCodeOmissionPublished<T extends object>(output: object, published: T): T {
  const decide = DELIVERIES.get(output);
  if (decide) DELIVERIES.set(published, decide);
  return published;
}

/** Whether `output` goes to its caller now: a variant warning only if its omission is delivered; any other output always. */
function deliverable(output: unknown): boolean {
  const decide = typeof output === 'object' && output !== null ? DELIVERIES.get(output) : undefined;
  return decide === undefined || decide();
}

/**
 * What of `value` its caller receives as the instance's boundary hands it over (`guardOpenCodeInstance`), the one point a
 * variant warning is told: none of a warning whose omission is not delivered; a result with only its warnings delivered;
 * anything else whole.
 */
export function openCodeHandedOver(value: unknown): readonly unknown[] {
  if (value === null || typeof value !== 'object') return [value];
  if (DELIVERIES.has(value)) return deliverable(value) ? [value] : [];
  const { outputs } = value as { outputs?: unknown };
  if (!Array.isArray(outputs) || !outputs.some((output) => typeof output === 'object' && output !== null && DELIVERIES.has(output))) return [value];
  const kept = outputs.filter((output) => deliverable(output));
  const { outputs: _outputs, ...rest } = value as Readonly<Record<string, unknown>>;
  return [kept.length > 0 ? { ...rest, outputs: kept } : rest];
}

/** Omissions as notices naming only the model and variant ids `published` offers; another stays unnamed. */
export function openCodeOmissionNotices(omissions: readonly OpenCodeVariantOmission[], published: () => AgentConfigurationCatalog): readonly OpenCodeSettingNotice[] {
  if (omissions.length === 0) return [];
  const [models, variants] = [new Set<string>(), new Set<string>()];
  let catalog: AgentConfigurationCatalog | undefined;
  try {
    catalog = published();
  } catch { /* nothing named */ }
  for (const field of catalog?.fields ?? []) {
    if (field.fieldKind !== 'single_select') continue;
    for (const { optionId, dependentOptions } of field.options) {
      if (field.key === OPENCODE_MODEL_CONFIGURATION_KEY) models.add(optionId);
      if (field.key === OPENCODE_VARIANT_CONFIGURATION_KEY) variants.add(optionId);
      for (const entry of dependentOptions ?? []) for (const option of entry.options) variants.add(option.optionId);
    }
  }
  const named = (set: ReadonlySet<string>, id: string) => (id !== OPENCODE_DEFAULT_OPTION_ID && set.has(id) ? id : undefined);
  return omissions.map(({ model, variant }): OpenCodeSettingNotice => {
    const [shownModel, shownVariant] = [named(models, model), named(variants, variant)];
    return { kind: 'variant_not_sent', setting: 'model', ...(shownModel ? { model: shownModel } : {}), ...(shownVariant ? { variant: shownVariant } : {}) };
  });
}
