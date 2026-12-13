// ------------------------------------------------------------------------------------------------
//                displayMark.ts - Bounded, policy-independent marks before native requests (D55)
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH, type AgentRequest } from '@agen-ai/agent-protocol';
import { createAgentProviderEvidence, type AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeDisplay } from '../displayText.js';
import { openCodeOutput, openCodeProviderRefs, type OpenCodeTurnContext } from '../events/types.js';
import { joinOpenCodeSettled, openCodeUnsettled, type OpenCodeSettledText } from '../credentialStream.js';
import { openCodeEventOutput, type OpenCodeDraft } from '../fittedPositions.js';
import { isOpenCodeFittedText, type OpenCodeFittedText } from '../fittedText.js';
import type { OpenCodeNative } from '../raw.js';

export const OPENCODE_FORM_DISPLAY_ALTERED = 'opencode_form_display_altered';
export const OPENCODE_PERMISSION_DISPLAY_ALTERED = 'opencode_permission_display_altered';

const CHANGES = ['altered', 'hidden', 'truncated', 'unreadable'] as const;
export type OpenCodeRequestChange = Readonly<{ part: string; change: (typeof CHANGES)[number] }>;

/** Provider words, and OpenCode's own strings, each a native value of its own wherever the words put it. */
export type OpenCodeTextPiece = string | Readonly<{ native: string }>;

/** Text the provider composes around OpenCode's strings: each string settled whole as a value of its own, then joined with the provider's words. */
export interface OpenCodeComposedText {
  readonly settled: OpenCodeSettledText;
}

export function openCodeComposedText(pieces: readonly OpenCodeTextPiece[], settle: (text: string) => OpenCodeSettledText): OpenCodeComposedText {
  return Object.freeze({ settled: joinOpenCodeSettled(pieces.map((piece) => (typeof piece === 'string' ? openCodeUnsettled(piece) : settle(piece.native)))) });
}

/** The pieces as one text, each OpenCode string settled whole. */
export function openCodePiecesText(pieces: readonly OpenCodeTextPiece[], settle: (text: string) => OpenCodeSettledText): string {
  return openCodeComposedText(pieces, settle).settled.text;
}

const isComposed = (value: unknown): value is OpenCodeComposedText => typeof value === 'object' && value !== null && 'settled' in value;

/**
 * Records policy changes separately from fitting, at each native position that supplies form text. A composed text is
 * fitted as it was settled, each OpenCode string in it a value of its own.
 */
export function openCodeFormProse(display: OpenCodeDisplay, changes: OpenCodeRequestChange[]) {
  const observer = (part: string, written: string) => (policed: string | undefined, bounded: string | undefined) => {
    if (policed !== written) changes.push({ part, change: policed?.trim() ? 'altered' : 'hidden' });
    if (policed?.trim() && bounded !== policed) changes.push({ part, change: 'truncated' });
  };
  return (value: OpenCodeNative | OpenCodeComposedText | undefined, maximum: number, context: string, part: string): OpenCodeFittedText | undefined => {
    if (isComposed(value)) return display.bounded(value.settled, maximum, context, observer(part, value.settled.text));
    return display.text(value, maximum, context, typeof value === 'string' ? observer(part, display.credentials.redact(value)) : undefined);
  };
}

/** A piece of structural text: the provider's words, fitted text, or a native name (a form's key or choice value). */
export type OpenCodeStructuralPiece = string | OpenCodeFittedText | Readonly<{ name: string }>;

/**
 * Provider text holding native names, each as JSON and a verbatim span no guard matches into and no policy sees (a
 * name is structure, never text); fitted pieces kept with their spans, and any string settled as a native value of its
 * own. Fitted, as shown.
 */
export function openCodeStructuralText(display: OpenCodeDisplay, pieces: readonly OpenCodeStructuralPiece[]): OpenCodeFittedText {
  const { credentials } = display;
  return credentials.published(joinOpenCodeSettled(pieces.map((piece) => (typeof piece === 'string' ? credentials.settleValue(piece)
    : isOpenCodeFittedText(piece) ? credentials.recheck(piece) : credentials.verbatim(JSON.stringify(piece.name))))), true);
}

export function openCodeRequestText(display: OpenCodeDisplay, text: string): OpenCodeFittedText {
  const literals = [text];
  return display.compose(Object.assign(literals, { raw: literals }));
}

/** Provider evidence admits up to 100 entries per collection. Field names here have a fixed shape and fit its byte bound. */
const EVIDENCE_PARTS_PER_CHANGE = 100;

/** Consecutive positions use a range in the message; evidence names the individual positions. */
function partList(parts: readonly string[]): string {
  const listed: string[] = [];
  let run: { field: string; first: number; last: number } | undefined;
  const flush = () => {
    if (run) listed.push(run.first === run.last ? `${run.field}[${run.first}]` : `${run.field}[${run.first}..${run.last}]`);
    run = undefined;
  };
  for (const part of parts) {
    const indexed = /^(\w+)\[(\d+)\]$/u.exec(part);
    if (indexed && run?.field === indexed[1] && Number(indexed[2]) === run.last + 1) run.last += 1;
    else {
      flush();
      if (indexed) run = { field: indexed[1]!, first: Number(indexed[2]), last: Number(indexed[2]) };
      else listed.push(part);
    }
  }
  flush();
  return listed.join(', ');
}

export function openCodeRequestMark(input: {
  readonly context: OpenCodeTurnContext;
  readonly occurredAt: string;
  readonly request: OpenCodeDraft<AgentRequest>;
  readonly nativeId: string;
  readonly callId?: string | undefined;
  readonly changes: readonly OpenCodeRequestChange[];
}): readonly AgentProviderOutput[] {
  if (input.changes.length === 0) return [];
  const { request, context } = input;
  const { requestId } = request;
  const approval = request.requestKind === 'approval';
  const kind = approval ? 'permission' : 'form';
  const all = { altered: new Set<string>(), hidden: new Set<string>(), truncated: new Set<string>(), unreadable: new Set<string>() };
  for (const { part, change } of input.changes) all[change].add(part);
  const limited = (parts: ReadonlySet<string>) => [...parts].slice(0, EVIDENCE_PARTS_PER_CHANGE);
  const kept = { altered: limited(all.altered), hidden: limited(all.hidden), truncated: limited(all.truncated), unreadable: limited(all.unreadable) };
  let omitted = CHANGES.reduce((count, change) => count + all[change].size - kept[change].length, 0);
  const describe = () => {
    const details = CHANGES.flatMap((change) => kept[change].length ? [`${change}: ${partList(kept[change])}`] : []);
    return `OpenCode's ${kind} request ${requestId} has display changes${details.length ? ` (${details.join('; ')})` : ''}`
      + (omitted ? ` and ${omitted} more` : '.');
  };
  let message = describe();
  for (const change of [...CHANGES].reverse()) {
    while (message.length > AGENT_PROTOCOL_TEXT_MAX_LENGTH && kept[change].length > 0) {
      kept[change].pop();
      omitted += 1;
      message = describe();
    }
  }
  const marked = openCodeOutput(context, input.occurredAt, {
    type: 'runtime.warning',
    providerRefs: openCodeProviderRefs(context, input.callId, input.nativeId),
    payload: {
      code: approval ? OPENCODE_PERMISSION_DISPLAY_ALTERED : OPENCODE_FORM_DISPLAY_ALTERED,
      message: openCodeRequestText(context.display, message),
    },
  });
  if (marked.kind !== 'event') return [marked];
  const { altered, hidden, truncated, unreadable } = kept;
  // Each list the evidence bound or the message cut is named, so no shortened list reads as whole.
  const cut = CHANGES.filter((change) => kept[change].length < all[change].size);
  return [openCodeEventOutput(marked.event, { evidence: createAgentProviderEvidence({
    category: 'provider_event', source: approval ? 'permission.asked' : 'form.created',
    data: { requestId, altered, hidden, truncated, ...(unreadable.length ? { unreadable } : {}), omitted, ...(cut.length ? { truncatedLists: cut } : {}) },
  }) })];
}
