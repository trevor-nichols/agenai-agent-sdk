// ------------------------------------------------------------------------------------------------
//                effortOmissions.ts - Grok's effort omission frequency and public warning text
// ------------------------------------------------------------------------------------------------

import type { AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createProviderRuntimeEvent, type ProviderEventContext } from '@agen-ai/provider-kit';
import { GROK_BUILD_MODEL_CONFIGURATION_KEY, GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY } from './configurationCatalog.js';
import { grokBuildCredentialText } from './credentials.js';
import { containsGrokBuildSensitiveText, displayText } from './displayText.js';
import { publishGrokBuildOutput } from './publication.js';

export interface GrokBuildEffortOmissionCandidate {
  readonly model: string;
  readonly effort: string;
  readonly origin: 'choice' | 'restore' | 'compensation';
}

export interface GrokBuildEffortOmission extends GrokBuildEffortOmissionCandidate {
  readonly key: string;
  readonly deliveredKeys?: Set<string>;
}

export interface GrokBuildEffortOmissions {
  readonly choices: Set<string>;
  restores: Set<string>;
  readonly pendingTurn: GrokBuildEffortOmission[];
}

export function recordGrokBuildEffortOmission(
  memory: GrokBuildEffortOmissions,
  collector: GrokBuildEffortOmission[],
  omission: GrokBuildEffortOmissionCandidate,
): void {
  const key = omission.origin === 'choice' ? `${omission.model}\0${omission.effort}` : omission.model;
  const deliveredKeys = omission.origin === 'choice' ? memory.choices
    : omission.origin === 'restore' ? memory.restores : undefined;
  if (deliveredKeys) {
    const matching = (pending: GrokBuildEffortOmission) => pending.deliveredKeys === deliveredKeys && pending.key === key;
    // An opening or restart already owns its pending notice, even if an idle selection evaluates it again.
    if (deliveredKeys.has(key) || memory.pendingTurn.some(matching)
      || (collector !== memory.pendingTurn && collector.some(matching))) return;
  }
  collector.push({ ...omission, key, deliveredKeys });
}

const DELIVERIES = new WeakMap<AgentProviderOutput, () => boolean>();
const ALREADY_HANDED_OVER = () => false;

export function isGrokBuildEffortOmissionWarning(output: AgentProviderOutput): boolean {
  return DELIVERIES.has(output);
}

export function handOverGrokBuildEffortOmissionWarning(output: AgentProviderOutput): boolean {
  const deliver = DELIVERIES.get(output);
  if (deliver === undefined) return true;
  DELIVERIES.set(output, ALREADY_HANDED_OVER);
  return deliver();
}

/** Undefined means the catalog never offered the name. Null means the policy refused its use in prose. */
function publishedName(catalog: AgentConfigurationCatalog, key: string, value: string): string | null | undefined {
  const offered = catalog.fields.some((field) => field.fieldKind === 'single_select' && field.options.some((option) =>
    (field.key === key && option.optionId === value) || option.dependentOptions?.some((entry) =>
      entry.fieldKey === key && entry.options.some((candidate) => candidate.optionId === value))));
  if (!offered) return undefined;
  if (containsGrokBuildSensitiveText(value)) return null;
  return displayText(value, 'setting.kept') ?? null;
}

const GENERIC = 'Grok Build did not send the reasoning effort for the current model.';

function omissionMessage({ model, effort }: GrokBuildEffortOmission, catalog: AgentConfigurationCatalog | undefined): string {
  if (catalog === undefined) return GENERIC;
  const shownModel = publishedName(catalog, GROK_BUILD_MODEL_CONFIGURATION_KEY, model);
  const shownEffort = publishedName(catalog, GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY, effort);
  if (shownModel === null || shownEffort === null) return GENERIC;
  const modelText = shownModel === undefined ? 'the current model' : `model "${shownModel}"`;
  const effortText = shownEffort === undefined ? 'the reasoning effort' : `reasoning effort "${shownEffort}"`;
  return `Grok Build did not send ${effortText} for ${modelText}.`;
}

/** Both routes publish here. Only a successful caller handoff drains an entry or claims its frequency key. */
export function grokBuildEffortOmissionWarnings(
  context: ProviderEventContext,
  occurredAt: string,
  pending: GrokBuildEffortOmission[],
  readCatalog: () => AgentConfigurationCatalog,
): AgentProviderOutput[] {
  if (pending.length === 0) return [];
  let catalog: AgentConfigurationCatalog | undefined;
  try { catalog = readCatalog(); } catch { /* The receipt or turn can use the fixed text without the catalog. */ }
  const publish = (message: string) => publishGrokBuildOutput(createProviderRuntimeEvent({
    context, occurredAt, event: { type: 'runtime.warning', payload: {
      code: 'grok_build_effort_not_sent', message: grokBuildCredentialText(message),
    } },
  }));
  return pending.flatMap((omission) => {
    let output: AgentProviderOutput;
    try { output = publish(omissionMessage(omission, catalog)); }
    catch {
      try { output = publish(GENERIC); }
      catch { return []; } // Even the fixed event may carry a correlation field the boundary refuses.
    }
    DELIVERIES.set(output, () => {
      const index = pending.indexOf(omission);
      if (index === -1) return false;
      pending.splice(index, 1);
      const { deliveredKeys, key } = omission;
      if (deliveredKeys?.has(key)) return false;
      deliveredKeys?.add(key);
      return true;
    });
    return [output];
  });
}
