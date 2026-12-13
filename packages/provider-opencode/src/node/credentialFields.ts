// ------------------------------------------------------------------------------------------------
//                credentialFields.ts - The credential guard rewrites text only, never a protocol value (item 6)
// ------------------------------------------------------------------------------------------------

import type { AgentAccountQuotaSnapshot } from '@agen-ai/agent-protocol';
import { AgentErrorSchema } from '@agen-ai/agent-protocol/zod';
import type { AgentAuthenticationProgress, createAgentAuthenticationOutput } from '@agen-ai/agent-runtime';

import { OPENCODE_CREDENTIAL_PLACEHOLDER } from './credentialStream.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { fitOpenCodeSettledText, type OpenCodeTextForm } from './fit.js';
import { openCodeFittedAt, openCodeFittedOf, openCodeHoldFitted, openCodeMoveFitted, type OpenCodePath } from './fittedPositions.js';
import type { OpenCodeFittedText } from './fittedText.js';
import { isProtocolText, isProtocolValid, mapProtocolStrings, protocolTextBound, type ProtocolSchema } from './protocolShapes.js';

/**
 * `value` with the instance's credentials replaced in its text-bearing fields only, read by its protocol `schema`.
 * Codes, enum members, timestamps, field names, digests and every identifier (a provider reference, a session, message
 * or call id, a catalog option id) are never touched, so a credential that spells part of one (`tool`, `call`,
 * `completed`) never makes an invalid value and an id always routes, resumes and selects. Fitted text the value holds
 * (`fittedPositions.ts`, read by position, never by what a string says) is checked again only for whole credentials
 * learned since, never into a span; any other text is raw and settled as a native value. The result holds what it
 * publishes, by position. JSON the protocol does not shape is native data, its free text settled as raw and its keys,
 * identifiers and structure as they are.
 */
export function guardProtocolValue<T>(credentials: OpenCodeCredentialGuard, value: T, schema: ProtocolSchema): T {
  const fitted = new Map<OpenCodePath, OpenCodeFittedText>();
  const guarded = mapProtocolStrings(value, schema, {
    string: (text, at, path) => {
      if (!isProtocolText(at)) return text;
      const safe = guardText(credentials, openCodeFittedAt(value, path, text) ?? text, at);
      fitted.set(path, safe);
      return safe.text;
    },
    key: (key) => key,
    opaque: (data) => credentials.redactValue(data),
  }) as T;
  return openCodeHoldFitted(guarded, fitted);
}

const placeholder = (credentials: OpenCodeCredentialGuard) =>
  credentials.published({ text: OPENCODE_CREDENTIAL_PLACEHOLDER, spans: [[0, OPENCODE_CREDENTIAL_PLACEHOLDER.length]] });

/**
 * One text field guarded, and still valid: a placeholder's growth past its bound is cut by the one fitter between units
 * of what the field publishes, and a field even that cannot make valid is the placeholder.
 */
function guardText(credentials: OpenCodeCredentialGuard, value: OpenCodeFittedText | string, schema: ProtocolSchema): OpenCodeFittedText {
  const guarded = credentials.guard(value);
  if (guarded.text === (typeof value === 'string' ? value : value.text) || isProtocolValid(schema, guarded.text)) return guarded;
  const { maximum, canonical } = protocolTextBound(schema);
  const cut = maximum === undefined ? undefined : fitOpenCodeSettledText(guarded, maximum, canonical ? 'canonical' : 'verbatim');
  return cut !== undefined && isProtocolValid(schema, cut.text) ? credentials.published(cut, guarded.shown) : placeholder(credentials);
}

/** The protocol's account, plan and window labels: one line, within 160 characters. */
const QUOTA_LABEL = Object.freeze({ maximum: 160, form: 'single_line' as const });

/**
 * An account quota snapshot: its account, plan and window labels are text; its model ids (OpenCode's), and its source,
 * pool and window ids (the runtime's and the provider's own, which a failure's quota reference names too) are machine
 * identifiers, verbatim.
 */
export function guardAccountQuotaSnapshot(credentials: OpenCodeCredentialGuard, snapshot: AgentAccountQuotaSnapshot): AgentAccountQuotaSnapshot {
  if (snapshot.state !== 'available') return snapshot;
  const fitted = openCodeFittedOf(snapshot);
  const windows = snapshot.windows.map((window, index) => guardTextFields(credentials,
    openCodeHoldFitted(window, openCodeMoveFitted(fitted, `windows/${index}`, '')), ['label'], QUOTA_LABEL));
  const labels = guardTextFields(credentials, snapshot, ['accountLabel', 'planLabel'], QUOTA_LABEL);
  return labels === snapshot && windows.every((window, index) => window === snapshot.windows[index]) ? snapshot : { ...labels, windows };
}

/** A field's bound and form, for text a whole replacement might grow past it. */
export type OpenCodeTextBound = Readonly<{ maximum: number; form: OpenCodeTextForm }>;

/**
 * The text of an object's named fields, everything else kept: guarded (fitted text it holds checked again between its
 * spans, raw text settled as a native value), and cut again by the one fitter if a placeholder grows it past `bound`.
 */
export function guardTextFields<T extends object>(credentials: OpenCodeCredentialGuard, value: T, keys: readonly (keyof T)[], bound?: OpenCodeTextBound): T {
  let changed = false;
  const next = { ...value };
  const fitted = new Map(openCodeFittedOf(value) ?? []);
  for (const key of keys) {
    const text = value[key];
    if (typeof text !== 'string') continue;
    const rechecked = credentials.guard(openCodeFittedAt(value, String(key), text) ?? text);
    const cut = bound === undefined || rechecked.text.length <= bound.maximum ? rechecked : fitOpenCodeSettledText(rechecked, bound.maximum, bound.form);
    const safe = cut === undefined ? placeholder(credentials) : cut === rechecked ? rechecked : credentials.published(cut, rechecked.shown);
    fitted.set(String(key), safe);
    if (safe.text !== text) [next[key], changed] = [safe.text as T[typeof key], true];
  }
  return openCodeHoldFitted(changed ? next : value, fitted);
}

/** An error's message and its other text; its code, category and recovery as they are. */
export const guardError = <E>(credentials: OpenCodeCredentialGuard, error: E): E => guardProtocolValue(credentials, error, AgentErrorSchema);

type Progress = Partial<Omit<Parameters<typeof createAgentAuthenticationOutput>[0], 'attemptId' | 'status' | 'occurredAt'>>;
type Interaction = NonNullable<AgentAuthenticationProgress['interaction']>;

/** What an interaction shows (a URL, a code, terminal output, a command and its arguments); its kind, offset and flags as they are. */
function guardInteraction(credentials: OpenCodeCredentialGuard, interaction: Interaction): Interaction {
  switch (interaction.kind) {
    case 'browser': return guardTextFields(credentials, interaction, ['url']);
    case 'device_code': return guardTextFields(credentials, interaction, ['verificationUrl', 'userCode']);
    case 'terminal': return guardTextFields(credentials, interaction, ['output']);
    case 'command': {
      const args = interaction.args.map((arg, index) => credentials.guard(openCodeFittedAt(interaction, `args/${index}`, arg) ?? arg).text);
      const command = guardTextFields(credentials, interaction, ['command']);
      return command === interaction && args.every((arg, index) => arg === interaction.args[index]) ? interaction : { ...command, args };
    }
  }
}

/**
 * A login's progress: its verification URL, code and account label are text, and the interaction repeats them through
 * the same replacement. OpenCode's login id is an identifier, verbatim, left out only when it is, as a whole, a
 * credential. Its status, attempt id and timestamps are the protocol's.
 */
export function guardAuthenticationProgress<P extends Progress>(credentials: OpenCodeCredentialGuard, progress: P): P {
  const guarded = guardTextFields(credentials, progress, ['verificationUrl', 'userCode', 'accountLabel'] as (keyof P)[]);
  const { providerLoginId, ...withoutLogin } = guarded;
  const texts = typeof providerLoginId === 'string' && credentials.protects(providerLoginId) ? withoutLogin as P : guarded;
  const interaction = progress.interaction === undefined ? undefined : guardInteraction(credentials, progress.interaction);
  const error = progress.error === undefined ? undefined : guardError(credentials, progress.error);
  if (texts === progress && interaction === progress.interaction && error === progress.error) return progress;
  return openCodeHoldFitted({ ...texts, ...(interaction === undefined ? {} : { interaction }), ...(error === undefined ? {} : { error }) },
    new Map([...openCodeFittedOf(texts) ?? [], ...openCodeMoveFitted(openCodeFittedOf(interaction), '', 'interaction')]));
}
