// ------------------------------------------------------------------------------------------------
//                displayText.ts - The one display-text function every published string goes through
// ------------------------------------------------------------------------------------------------
// Order (checklist 2 and 6): the credential guard first, then Agent Protocol bounds, then the optional
// application policy exactly once. A bounded or trimmed field is settled WHOLE by D56 (view (a) ends where
// the native value ends), and the one fitter (fit.ts) cuts the published text only between units, a
// placeholder being one unit; canonical forms are trimmed. Size limits are checked on the published text,
// so a placeholder never pushes a field past its bound and no prompt is lost to a credential. What the
// policy returns is never judged again (only whole credentials are replaced in it) and is published whole
// or left out. With no policy, text passes unchanged.

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  AGENT_OPERATION_OUTPUT_TEXT_MAX_LENGTH, AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH, AGENT_APPROVAL_LABEL_MAX_LENGTH, AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH,
  AGENT_COLLABORATION_PROGRESS_MAX_LENGTH, AGENT_COLLABORATION_TITLE_MAX_LENGTH, AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH,
  AGENT_CONFIGURATION_LABEL_MAX_LENGTH, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, AGENT_PROTOCOL_TEXT_MAX_LENGTH,
} from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import { PROVIDER_PLAN_MARKDOWN_MAX_BYTES } from '@agen-ai/provider-kit/node';

import { CLAUDE_CODE_PROVIDER_KEY } from '../index.js';
import { invokeClaudeCodeCallback } from './diagnostics.js';
import { settleClaudeCodeValue, withClaudeCodeCredentials, type ClaudeCodeCredentialGuard, type ClaudeCodeStreamText } from './credentials.js';
import {
  claudeCodeNonEmpty, claudeCodeProjectionText, claudeCodeProviderFitted, claudeCodeProviderText, claudeCodeSettledText, fitClaudeCodePublished,
  type ClaudeCodeFitted, type ClaudeCodePublishedText,
} from './fit.js';

const display = new AsyncLocalStorage<ProviderDisplayPolicy | undefined>();
const guards = new WeakMap<ProviderDisplayPolicy, ClaudeCodeCredentialGuard>();
/** The application's own policy inside each wrapper. */
const applicationPolicies = new WeakMap<ProviderDisplayPolicy, ProviderDisplayPolicy>();
const SUMMARY = AGENT_PROTOCOL_SUMMARY_MAX_LENGTH;
const TEXT = AGENT_PROTOCOL_TEXT_MAX_LENGTH;

/**
 * Field role to [maximum length, form, unit]; `null` fields are chunked or unbounded by the protocol. Lengths
 * count UTF-16 code units unless the unit is `utf8` (bytes).
 * `free`: any text. Canonical fields admit no surrounding whitespace: `whole` fields are omitted rather
 * than altered, because the exact text is published elsewhere too (a tool's or command's item title, a
 * subagent's own text items for its progress and summary);
 * `trimmed` fields are the text's only home, so only the surrounding whitespace the protocol forbids goes.
 */
export const CLAUDE_CODE_DISPLAY_FIELDS = {
  delta: null, 'tool.output': null, path: null, workingPath: null,
  'plan.markdown': [PROVIDER_PLAN_MARKDOWN_MAX_BYTES, 'free', 'utf8'],
  title: [200, 'free'], toolName: [160, 'whole'], serverName: [160, 'whole'], commandSummary: [SUMMARY, 'whole'],
  actionSummary: [SUMMARY, 'trimmed'], querySummary: [SUMMARY, 'trimmed'],
  'request.prompt': [TEXT, 'trimmed'], 'request.subject': [AGENT_APPROVAL_LABEL_MAX_LENGTH, 'trimmed'],
  label: [AGENT_APPROVAL_LABEL_MAX_LENGTH, 'trimmed'], 'request.description': [AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH, 'trimmed'],
  'elicitation.question': [TEXT, 'free'], 'elicitation.label': [200, 'free'], 'elicitation.option': [200, 'free'],
  'elicitation.description': [SUMMARY, 'free'],
  'collaboration.title': [AGENT_COLLABORATION_TITLE_MAX_LENGTH, 'trimmed'],
  'collaboration.objective': [AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH, 'trimmed'],
  'collaboration.progress': [AGENT_COLLABORATION_PROGRESS_MAX_LENGTH, 'whole'],
  'plan.step': [TEXT, 'free'], 'warning.message': [TEXT, 'trimmed'], 'error.message': [TEXT, 'trimmed'],
  'configuration.label': [AGENT_CONFIGURATION_LABEL_MAX_LENGTH, 'trimmed'],
  'configuration.description': [AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH, 'trimmed'],
  'readiness.message': [TEXT, 'trimmed'], 'environment.name': [200, 'trimmed'], 'environment.summary': [2_000, 'trimmed'],
  'operation.output': [AGENT_OPERATION_OUTPUT_TEXT_MAX_LENGTH, 'trimmed'],
} as const;

export type ClaudeCodeDisplayField = keyof typeof CLAUDE_CODE_DISPLAY_FIELDS;
/** Every field but stream text, which reaches the policy only through `displayStreamText`. */
export type ClaudeCodeTextField = Exclude<ClaudeCodeDisplayField, 'delta' | 'tool.output'>;
type Unit = 'utf16' | 'utf8';
type Rule = readonly [number, 'free' | 'whole' | 'trimmed', Unit?];
const STREAM_FIELDS = new Set<string>(['delta', 'tool.output']);

/** Wrap the application's policy so the guard always runs first and last, whatever the policy returns. */
export function createClaudeCodeDisplayPolicy(policy: ProviderDisplayPolicy | undefined,
  guard: ClaudeCodeCredentialGuard | undefined, failed?: () => void): ProviderDisplayPolicy | undefined {
  if (!guard) return policy;
  const wrapped: ProviderDisplayPolicy = (raw, context) => {
    // Stream text arrives already resolved by its public stream (D56); every other field is one whole native value.
    const redact = context.kind === 'display' && STREAM_FIELDS.has(context.field) ? guard.redactChunk : guard.redact;
    const safe = redact(raw);
    const shown: unknown = policy ? invokeClaudeCodeCallback(failed, policy, safe, context) : safe;
    return typeof shown === 'string' ? redact(shown) : undefined;
  };
  guards.set(wrapped, guard);
  if (policy) applicationPolicies.set(wrapped, policy);
  return wrapped;
}

export function withClaudeCodeDisplayPolicy<Result>(policy: ProviderDisplayPolicy | undefined, operation: () => Result): Result {
  return withClaudeCodeCredentials(policy && guards.get(policy), () => display.run(policy, operation));
}

/** Whether an application policy (not only the credential guard) is in effect. */
export function hasClaudeCodeApplicationPolicy(): boolean {
  const policy = display.getStore();
  return policy !== undefined && (!guards.has(policy) || applicationPolicies.has(policy));
}

/** An application policy that throws or answers with anything but a string refuses the value: it is omitted, never published unfiltered. */
function applyPolicy(policy: ProviderDisplayPolicy, value: string, field: string): string | undefined {
  const shown = invokeClaudeCodeCallback(undefined, policy, value, { field, kind: 'display', providerKey: CLAUDE_CODE_PROVIDER_KEY });
  return typeof shown === 'string' ? shown : undefined;
}

export interface ClaudeCodeDisplayCut {
  readonly text: ClaudeCodeFitted | undefined;
  /** The bound left out some of Claude's text. */
  readonly truncated: boolean;
}

/**
 * Claude's text for a field, and whether the bound truncated it. The native value is settled whole and fitted (fit.ts); an
 * application policy then sees the fitted text once, and its projection is published whole or left out when it no longer fits.
 * `maximum` bounds a field tighter than its role does (a quota label).
 */
export function claudeCodeDisplayCut(raw: unknown, field: ClaudeCodeTextField, maximum?: number): ClaudeCodeDisplayCut {
  if (typeof raw !== 'string') return { text: undefined, truncated: false };
  const policy = display.getStore();
  return displaySettled(settleClaudeCodeValue(raw, policy && guards.get(policy)), raw, field, maximum);
}

/**
 * A field derived from one native value by cutting it between raw positions (an MCP tool's server or name, a relative path): the
 * whole value is settled, its published form is cut at the raw positions (a run across a cut one placeholder), and the field's bound,
 * form and policy then apply as for any value.
 */
export function claudeCodeDisplayRange(value: string, from: number, to: number, field: ClaudeCodeTextField): ClaudeCodeFitted | undefined {
  const policy = display.getStore();
  const guard = policy && guards.get(policy);
  const range = guard ? claudeCodeSettledText(guard.settleRange(value, from, to)) : claudeCodeProviderText(value.slice(from, to));
  return displaySettled(range, value.slice(from, to), field).text;
}

/** Settled published text for `field` (`raw` is the native text it stands for): fitted within the bound, then the policy once. */
function displaySettled(settled: ClaudeCodePublishedText, raw: string, field: ClaudeCodeTextField, maximum?: number): ClaudeCodeDisplayCut {
  const policy = display.getStore();
  const rule: Rule = CLAUDE_CODE_DISPLAY_FIELDS[field] ?? (maximum === undefined ? [Number.POSITIVE_INFINITY, 'free'] : [maximum, 'free']);
  const [limit, form, unit = 'utf16'] = rule;
  const bound = Math.min(limit, maximum ?? limit);
  // A whole field is omitted rather than altered: its exact text is published elsewhere too.
  if (form === 'whole' && raw !== raw.trim()) return { text: undefined, truncated: false };
  const guard = policy && guards.get(policy);
  const { fitted, truncated } = fitClaudeCodePublished(settled, bound, form === 'free' ? 'none' : 'both', unit);
  const application = guard ? applicationPolicies.get(policy!) : policy;
  if (!application) return { text: claudeCodeNonEmpty(fitted), truncated };
  let shown = applyPolicy(application, fitted.text, field);
  if (shown !== undefined && guard) shown = guard.redactChunk(shown);
  if (shown === undefined || (form === 'whole' && shown !== shown.trim())) return { text: undefined, truncated };
  if (shown === fitted.text) return { text: claudeCodeNonEmpty(fitted), truncated };
  // The projection is one atomic unit: published whole, or left out when it no longer fits.
  const projected = fitClaudeCodePublished(claudeCodeProjectionText(shown), bound, form === 'free' ? 'none' : 'both', unit);
  return projected.truncated ? { text: undefined, truncated: true } : { text: claudeCodeNonEmpty(projected.fitted), truncated };
}

/** Stream text, which its public stream already settled across the stream: the application policy once, then whole credentials only. */
export function displayStreamText(resolved: ClaudeCodeStreamText, field: 'delta' | 'tool.output'): ClaudeCodeStreamText | undefined {
  const policy = display.getStore();
  if (policy === undefined || !resolved) return resolved || undefined;
  const shown = applyPolicy(policy, resolved, field);
  if (!shown || shown === resolved) return shown ? resolved : undefined;
  return shown as ClaudeCodeStreamText;
}

/** A whole native value published both as stream text and as a field (a block's final text): one settlement, the policy once. */
export function displayWholeText(settled: ClaudeCodeFitted, field: 'delta' | 'tool.output'): ClaudeCodeFitted | undefined {
  const shown = displayStreamText(settled.text as ClaudeCodeStreamText, field);
  if (shown === undefined) return undefined;
  return shown === settled.text ? settled : fitClaudeCodePublished(claudeCodeProjectionText(shown), Number.POSITIVE_INFINITY).fitted;
}

/** Text derived from published text (a relative path): the application policy once, then whole credentials only, never re-judged. */
export function displayDerivedText(published: ClaudeCodeFitted, field: ClaudeCodeDisplayField): ClaudeCodeFitted | undefined {
  const policy = display.getStore();
  if (policy === undefined) return published;
  const guard = guards.get(policy);
  const application = guard ? applicationPolicies.get(policy) : policy;
  let shown = application ? applyPolicy(application, published.text, field) : published.text;
  if (shown !== undefined && guard) shown = guard.redactChunk(shown);
  if (shown === undefined) return undefined;
  if (shown === published.text) return published;
  return fitClaudeCodePublished(claudeCodeProjectionText(shown), Number.POSITIVE_INFINITY).fitted;
}

export function displayText(raw: unknown, field: ClaudeCodeTextField, maximum?: number): ClaudeCodeFitted | undefined {
  return claudeCodeDisplayCut(raw, field, maximum).text;
}

/** Text that must stay non-empty for the protocol, falling back to a provider-written phrase. */
export function displayTextOr(raw: unknown, field: ClaudeCodeTextField, fallback: string): ClaudeCodeFitted {
  return displayText(raw, field) ?? claudeCodeProviderFitted(fallback);
}
