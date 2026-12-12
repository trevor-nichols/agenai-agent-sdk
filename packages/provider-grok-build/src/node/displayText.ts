// ------------------------------------------------------------------------------------------------
//                displayText.ts - Raw native display policy and Agent Protocol field bounds
// ------------------------------------------------------------------------------------------------

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH, AGENT_APPROVAL_LABEL_MAX_LENGTH, AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH,
  AGENT_COLLABORATION_TITLE_MAX_LENGTH, AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH, AGENT_CONFIGURATION_LABEL_MAX_LENGTH,
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, AGENT_PROTOCOL_TEXT_MAX_LENGTH,
} from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import { GROK_BUILD_PROVIDER_KEY } from '../identity.js';
import { grokBuildCredentialText, withGrokBuildCredentials, type GrokBuildCredentialGuard } from './credentials.js';

const display = new AsyncLocalStorage<ProviderDisplayPolicy | undefined>();
const guards = new WeakMap<ProviderDisplayPolicy, GrokBuildCredentialGuard>();
const applicationPolicies = new WeakSet<ProviderDisplayPolicy>();
const SUMMARY = AGENT_PROTOCOL_SUMMARY_MAX_LENGTH;
const TEXT = AGENT_PROTOCOL_TEXT_MAX_LENGTH;
const OPTION_LABEL = AGENT_CONFIGURATION_LABEL_MAX_LENGTH;
const OPTION_DESCRIPTION = AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH;
const DISPLAY_FIELDS = {
  delta: null, 'tool.output': null, 'plan.markdown': null,
  title: [200, false], toolName: [160, true], serverName: null,
  commandSummary: [SUMMARY, true], actionSummary: [SUMMARY, true], querySummary: [SUMMARY, true],
  path: null, workingPath: null, 'permission.detail': [TEXT, false],
  label: [AGENT_APPROVAL_LABEL_MAX_LENGTH, true], 'permission.description': [AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH, true],
  'elicitation.question': [TEXT, false], 'elicitation.option': [200, false], 'elicitation.description': [SUMMARY, false],
  'setting.kept': [SUMMARY, true], 'plan.step': [TEXT, false], 'prompt.error': [TEXT, true],
  'collaboration.description': [AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH, true],
  'collaboration.type': [AGENT_COLLABORATION_TITLE_MAX_LENGTH, true],
  'model.label': [OPTION_LABEL, true], 'model.description': [OPTION_DESCRIPTION, true],
  'reasoningEffort.label': [OPTION_LABEL, true], 'reasoningEffort.description': [OPTION_DESCRIPTION, true],
  'configuration.default.label': [OPTION_LABEL, true], 'configuration.sessionChoice.label': [OPTION_LABEL, true],
  'configuration.permission.label': [OPTION_LABEL, true],
  'environment.name': [200, true], 'environment.summary': [2_000, true],
} as const;

export type GrokBuildDisplayField = keyof typeof DISPLAY_FIELDS;

export function createGrokBuildDisplayPolicy(policy: ProviderDisplayPolicy | undefined, guard: GrokBuildCredentialGuard | undefined) {
  if (!guard) return memoizeGrokBuildDisplayPolicy(policy);
  const memoized = memoizeGrokBuildDisplayPolicy((raw, input) => {
    const safe = guard.redact(raw);
    if (input.kind === 'identity' && safe !== raw) return safe;
    const shown = policy ? policy(safe, input) : safe;
    return shown === undefined ? undefined : guard.redact(shown);
  })!;
  guards.set(memoized, guard);
  if (policy) applicationPolicies.add(memoized);
  return memoized;
}

/** One instance-local memo, including policy omissions. Evict old native values under the byte cap. */
export function memoizeGrokBuildDisplayPolicy(policy: ProviderDisplayPolicy | undefined): ProviderDisplayPolicy | undefined {
  if (!policy) return undefined;
  const values = new Map<string, { shown: string | undefined; bytes: number }>();
  const maximumBytes = 32 * 1_024 * 1_024;
  let bytes = 0;
  return (raw, input) => {
    if (input.kind !== 'display') return policy(raw, input);
    const key = `${input.field}\0${raw}`;
    const previous = values.get(key);
    if (previous) return previous.shown;
    const shown = policy(raw, input);
    const retained = (key.length + (shown?.length ?? 0)) * 2;
    if (retained <= maximumBytes) {
      while (bytes + retained > maximumBytes || values.size >= 16_384) {
        const oldest = values.keys().next().value!;
        bytes -= values.get(oldest)!.bytes;
        values.delete(oldest);
      }
      values.set(key, { shown, bytes: retained });
      bytes += retained;
    }
    return shown;
  };
}

export function withGrokBuildDisplayPolicy<Result>(policy: ProviderDisplayPolicy | undefined, operation: () => Result): Result {
  return withGrokBuildCredentials(policy && guards.get(policy), () => display.run(policy, operation));
}

export function hasGrokBuildDisplayPolicy(): boolean {
  const policy = display.getStore();
  return policy !== undefined && (!guards.has(policy) || applicationPolicies.has(policy));
}

export function containsGrokBuildSensitiveText(value: string, field = 'identity'): boolean {
  const policy = display.getStore();
  const safe = grokBuildCredentialText(value);
  return hasGrokBuildDisplayPolicy() && policy?.(safe, { field, kind: 'identity', providerKey: GROK_BUILD_PROVIDER_KEY }) !== safe;
}

/** Protocol lengths count UTF-16 code units. Keep the final scalar whole. */
export function boundGrokBuildText(value: string, maximum: number): string {
  return value.length <= maximum ? value : value.slice(0, maximum).replace(/[\uD800-\uDBFF]$/u, '');
}

export function displayText(raw: unknown, field: GrokBuildDisplayField): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const policy = display.getStore();
  const shown = policy === undefined ? raw : policy(raw, { field, kind: 'display', providerKey: GROK_BUILD_PROVIDER_KEY });
  if (shown === undefined) return undefined;
  if (field.startsWith('elicitation.') && shown !== grokBuildCredentialText(raw)
    && !/[\p{L}\p{N}]/u.test(shown.replace(/\[redacted(?:-url)?\]/gu, ''))) return undefined;
  const rule = DISPLAY_FIELDS[field];
  if (rule === null) return shown;
  const [maximum, canonical] = rule;
  return canonical ? boundGrokBuildText(shown.trim(), maximum).trimEnd() || undefined : boundGrokBuildText(shown, maximum);
}
