// ------------------------------------------------------------------------------------------------
//                questions.ts - OpenCode question forms as structured elicitations with exact replies
// ------------------------------------------------------------------------------------------------

import {
  AGENT_ELICITATION_FIELDS_MAX_LENGTH,
  AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH,
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH,
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  parseAgentRequestFieldId,
  type AgentRequest,
  type AgentRequestResolution,
  type AgentTextElicitationField,
} from '@agen-ai/agent-protocol';

import type { OpenCodeDisplay } from '../displayText.js';
import type { OpenCodeEvent } from '../events/stream.js';
import { nativeId, nativeRecord, openCodeLocalId } from '../events/types.js';
import type { OpenCodeDraft } from '../fittedPositions.js';
import type { OpenCodeFittedText } from '../fittedText.js';
import { type OpenCodeNative, openCodeProviderText } from '../raw.js';
import type { OpenCodeOpenRequest } from '../requestLedger.js';
import { openCodeFormProse, openCodeRequestText, openCodeStructuralText, type OpenCodeRequestChange } from './displayMark.js';
import { openCodeAnswerProblem, readOpenCodeAdditionalAnswers } from './formAnswer.js';
import { openCodeFormCarrierEntry, openCodeFormField, openCodeFormFieldRequired, type OpenCodeNativeFormField } from './formFields.js';
import { OpenCodeAnswerRefusal, type OpenCodeFormValue, type OpenCodeRequestReply } from './types.js';

export interface OpenCodeFormAsk extends Pick<OpenCodeOpenRequest, 'nativeId' | 'sessionId'> {
  readonly title: OpenCodeNative | undefined;
  /** What OpenCode's TUI shows above the fields (`metadata.message`, such as an MCP server's request). */
  readonly message: OpenCodeNative | undefined;
  readonly fields: unknown;
  readonly toolCallId?: string;
  readonly toolMessageId?: string;
  /**
   * OpenCode's question tool asks what the model wrote: its choices' values are the model's text, never structure. An MCP
   * elicitation relays a server's schema. Any other form (a plugin's, an API client's) fails closed (`formFields.ts`).
   */
  readonly authored: 'model' | 'harness' | 'other';
}

const AUTHORED: Readonly<Record<string, OpenCodeFormAsk['authored']>> = { question: 'model', 'mcp-elicitation': 'harness' };

/** OpenCode's title for a question tool's form, which names no question of its own. */
const UNTITLED_FORM = 'Questions';

/** OpenCode's form identity and any readable title, message and fields. */
export function parseOpenCodeFormAsk(event: OpenCodeEvent, identity: OpenCodeOpenRequest): OpenCodeFormAsk {
  const form = nativeRecord(event.data.form);
  const metadata = nativeRecord(form?.metadata);
  const tool = nativeRecord(metadata?.tool);
  const toolCallId = nativeId(tool?.id);
  const toolMessageId = nativeId(tool?.messageID);
  return Object.freeze({
    nativeId: identity.nativeId, sessionId: identity.sessionId, title: form?.title, message: metadata?.message, fields: form?.fields,
    authored: typeof metadata?.kind === 'string' && Object.hasOwn(AUTHORED, metadata.kind) ? AUTHORED[metadata.kind]! : 'other',
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolMessageId ? { toolMessageId } : {}),
  });
}

/**
 * Complete keys and constraints take the budget before any title, description, placeholder or choice label: every
 * required entry first, whole, before any optional entry or notice; then optional entries, each leaving room for the
 * notice of what stays out. A notice with no room left is dropped; the D55 mark before the request still names the cut.
 */
function fitAdditionalDescription(display: OpenCodeDisplay, entries: readonly ReturnType<typeof openCodeFormCarrierEntry>[],
  changes: OpenCodeRequestChange[], local: boolean): OpenCodeFittedText {
  const maximum = AGENT_PROTOCOL_SUMMARY_MAX_LENGTH;
  let description = openCodeStructuralText(display, [local ? 'Enter a JSON object keyed by the field names below.'
    : 'Enter a JSON object keyed by the native field names.']);
  const notice = (count: number, requiredCount: number) =>
    requiredCount ? `\nRequired field details do not fit (${requiredCount} required; ${count} total omitted).` : count ? `\nand ${count} more` : '';
  const fits = (structure: OpenCodeFittedText, tail = '') => description.text.length + 1 + structure.text.length + tail.length <= maximum;
  const kept = new Set<ReturnType<typeof openCodeFormCarrierEntry>>();
  for (const entry of entries.filter(({ required }) => required)) {
    if (!fits(entry.structure)) continue;
    description = openCodeStructuralText(display, [description, '\n', entry.structure]);
    kept.add(entry);
  }
  const required = entries.filter((entry) => entry.required && !kept.has(entry)).length;
  let omitted = entries.length - kept.size;
  for (const entry of entries.filter(({ required: isRequired }) => !isRequired)) {
    if (!fits(entry.structure, notice(omitted - 1, required))) continue;
    description = openCodeStructuralText(display, [description, '\n', entry.structure]);
    omitted -= 1;
    kept.add(entry);
  }
  const tail = notice(omitted, required);
  if (omitted) changes.push({ part: 'additionalAnswers.description', change: 'truncated' });
  let text = openCodeStructuralText(display, description.text.length + tail.length <= maximum ? [description, tail] : [description]);
  const prose = openCodeFormProse(display, changes);
  for (const entry of entries) {
    for (const { name, piece } of entry.prose) {
      const prefix = openCodeStructuralText(display, ['\n', ...name, ' — ']);
      const room = kept.has(entry) ? Math.max(0, maximum - text.text.length - prefix.text.length) : 0;
      const part = prose(piece.value, room, piece.context, piece.part);
      if (part !== undefined) text = display.compose`${text}${prefix}${part}`;
    }
  }
  return text;
}

/** Known fields keep OpenCode's own keys and types. Unreadable fields can be answered in OpenCode's JSON form. */
export function openCodeQuestionRequest(input: {
  readonly ask: OpenCodeFormAsk;
  readonly requestId: AgentRequest['requestId'];
  readonly subagent: boolean;
  readonly display: OpenCodeDisplay;
  readonly fallback?: boolean;
}): Readonly<{
  request: OpenCodeDraft<AgentRequest>;
  answer: (resolution: AgentRequestResolution) => OpenCodeRequestReply;
  changes: readonly OpenCodeRequestChange[];
}> {
  const { ask, display, requestId } = input;
  const raw: readonly OpenCodeNative[] = Array.isArray(ask.fields) ? ask.fields : [];
  const keys = new Set<string>();
  const readable: { native: OpenCodeNativeFormField; index: number }[] = [];
  const changes: OpenCodeRequestChange[] = [];
  if (!raw.length) changes.push({ part: 'fields', change: 'unreadable' });
  for (const [index, entry] of raw.entries()) {
    const field = nativeRecord(entry);
    const key = field?.key;
    if (typeof key !== 'string' || keys.has(key)) {
      changes.push({ part: `fields[${index}]`, change: 'unreadable' });
      continue;
    }
    keys.add(key);
    readable.push({ native: { ...field, key }, index });
  }
  const unreadable = !raw.length || readable.length !== raw.length;
  const additional = input.fallback || unreadable || readable.length > AGENT_ELICITATION_FIELDS_MAX_LENGTH;
  const slots = input.fallback ? 0 : AGENT_ELICITATION_FIELDS_MAX_LENGTH - (additional ? 1 : 0);
  const ordered = readable.length > slots ? [...readable].sort((left, right) =>
    Number(openCodeFormFieldRequired(right.native)) - Number(openCodeFormFieldRequired(left.native))) : readable;
  const native = readable.map((entry) => entry.native);
  const shown = new Map<string, string>(readable.map((entry) => [entry.native.key, ask.authored === 'other' ? `field-${entry.index + 1}` : entry.native.key]));
  const keyOf = (key: string) => shown.get(key) ?? key;
  const nativeKey = new Map([...shown].map(([key, name]) => [name, key]));
  const common = { display, fields: native, changes, authored: ask.authored, keyOf };
  const direct = ordered.slice(0, slots);
  const inDirect = new Set(direct);
  const asked = direct.map((entry) => openCodeFormField({ ...common, ...entry, requestId }));
  const overflow = readable.filter((entry) => !inDirect.has(entry));
  for (const { index } of overflow) changes.push({ part: `fields[${index}]`, change: 'truncated' });
  const carried = new Map<string, ReturnType<typeof openCodeFormCarrierEntry>>(overflow.map((entry) => [keyOf(entry.native.key), openCodeFormCarrierEntry(
    { ...common, ...entry }, keyOf(entry.native.key),
  )]));
  const label = 'Additional answers (JSON object)';
  const additionalId = parseAgentRequestFieldId(openCodeLocalId('form-answer', requestId));
  const generic: OpenCodeDraft<AgentTextElicitationField> | undefined = additional ? {
    fieldId: additionalId, label: openCodeRequestText(display, label),
    description: fitAdditionalDescription(display, [...carried.values()], changes, ask.authored === 'other'),
    required: overflow.some(({ native }) => openCodeFormFieldRequired(native)), sensitivity: 'ordinary',
    kind: 'text', multiline: true, maxLength: AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH,
  } : undefined;
  const prose = openCodeFormProse(display, changes);
  const note = overflow.length > 0 && !input.fallback ? prose(
    openCodeProviderText(`OpenCode asks ${raw.length} questions. Use ${label} for the remaining ${overflow.length}.`), AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, 'question.hint', 'hint',
  ) : undefined;
  const prefix = input.subagent ? 'An OpenCode subagent asks:' : 'OpenCode asks:';
  const untitled = input.subagent ? 'An OpenCode subagent asks a question.' : 'OpenCode asks a question.';
  const room = AGENT_PROTOCOL_TEXT_MAX_LENGTH - (note === undefined ? 0 : note.text.length + 2);
  const message = input.fallback ? undefined : prose(ask.message, room - untitled.length - 2, 'question.message', 'metadata.message');
  const title = input.fallback || ask.title === UNTITLED_FORM ? undefined
    : prose(ask.title, room - prefix.length - 1 - (message === undefined ? 0 : message.text.length + 2), 'question.title', 'title');
  const head = title === undefined
    ? openCodeRequestText(display, untitled) : display.compose`${openCodeRequestText(display, prefix)} ${title}`;
  const prompt = [message, note].reduce<OpenCodeFittedText>((text, part) => part === undefined ? text : display.compose`${text}\n\n${part}`, head);
  const fields = [...asked.map(({ field }) => field), ...(generic ? [generic] : [])];
  const byId = new Map(asked.map((field) => [field.field.fieldId, field]));
  return {
    request: { requestKind: 'elicitation', requestId, prompt, fields },
    changes,
    answer(resolution) {
      if (resolution.requestKind !== 'elicitation') throw new Error('opencode_question_resolution_invalid');
      if (resolution.disposition === 'canceled') return { kind: 'form_cancel' };
      const answers: [string, OpenCodeFormValue][] = [];
      for (const value of resolution.answers) {
        if (generic && value.fieldId === additionalId && value.kind === 'text') {
          for (const [name, supplied] of readOpenCodeAdditionalAnswers(value.value)) {
            const entry = carried.get(name);
            const key = entry ? nativeKey.get(name)! : name;
            if (!entry && (keys.has(key) || !unreadable)) throw new OpenCodeAnswerRefusal('additional answers name an unoffered field');
            if (answers.some(([name]) => name === key)) throw new OpenCodeAnswerRefusal('additional answers repeat a field');
            answers.push([key, entry ? entry.decode(supplied) : supplied]);
          }
          continue;
        }
        const field = byId.get(value.fieldId);
        if (!field) throw new Error('opencode_question_field_unoffered');
        const encoded = field.encode(value);
        if (encoded !== undefined) answers.push([field.key, encoded]);
      }
      // Object.fromEntries makes even `__proto__` an own property.
      const answer = Object.fromEntries(answers);
      const problem = openCodeAnswerProblem(native, answer);
      if (problem) throw new OpenCodeAnswerRefusal(problem);
      return { kind: 'form_reply', answer };
    },
  };
}
