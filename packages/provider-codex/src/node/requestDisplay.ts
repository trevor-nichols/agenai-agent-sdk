import {
  AGENT_ELICITATION_OPTIONS_MAX_LENGTH, AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH,
  AGENT_PROTOCOL_EVENT_BYTES_LIMIT, AGENT_PROTOCOL_TEXT_MAX_LENGTH, AGENT_PROTOCOL_VERSION,
  parseAgentRequestFieldId, type AgentElicitationField, type AgentProviderRefs, type AgentRequest, type AgentRequestChoice,
} from '@agen-ai/agent-protocol';

import { boundCodexText, codexLiteralText, codexPromptFieldEdited, isCodexPublishedText, type CodexPublishedText } from './displayText.js';
import { markCodexProjectedTextTree } from './credentialBoundary.js';
import type { CodexMcpFieldResponse, CodexRuntimeMappingContext } from './mapperTypes.js';

/** Keep request text sourced until the budget is fitted. Structural strings keep their protocol types. */
export type CodexRequestWording<T> = T extends string ? T : T extends object ? {
  [K in keyof T]: K extends 'prompt' | 'title' | 'label' | 'description' | 'explanation' | 'confirmLabel'
    ? CodexPublishedText : CodexRequestWording<T[K]>;
} : T;

export type CodexRequestDraft = CodexRequestWording<AgentRequest>;
export type CodexFieldDraft = CodexRequestWording<AgentElicitationField>;
export type CodexChoiceDraft = CodexRequestWording<AgentRequestChoice>;

type FieldInput = {
  readonly fieldId: string;
  readonly label: CodexPublishedText;
  readonly description?: CodexPublishedText;
  readonly required: boolean;
  readonly sensitivity?: 'ordinary' | 'sensitive';
};

function fieldBase({ fieldId, ...input }: FieldInput) {
  return { ...input, fieldId: parseAgentRequestFieldId(fieldId), sensitivity: input.sensitivity ?? 'ordinary' };
}

export function codexTextRequestField(input: FieldInput & { readonly multiline?: boolean; readonly maxLength?: number }): CodexFieldDraft {
  const { multiline = false, maxLength = AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH, ...base } = input;
  return { ...fieldBase(base), kind: 'text', multiline, maxLength };
}

export function codexChoiceRequestField(input: FieldInput & {
  readonly options: readonly CodexChoiceDraft[]; readonly multiple: boolean; readonly allowOther: boolean;
}): CodexFieldDraft {
  const { multiple, allowOther, options, ...inputBase } = input;
  const base = { ...fieldBase(inputBase), options, allowOther };
  return multiple
    ? { ...base, kind: 'multi_select', maxSelections: Math.min(AGENT_ELICITATION_OPTIONS_MAX_LENGTH, options.length + (allowOther ? 1 : 0)) }
    : { ...base, kind: 'single_select' };
}

/** Report every changed field even when the paths do not fit in a single warning. */
export function codexRequestDisplayWarnings(requestId: string, fields: ReadonlySet<string>): string[] {
  const prefix = `Codex request ${requestId} has altered or truncated display fields (`;
  const warnings: string[] = [];
  let names = '';
  for (const field of fields) {
    if (prefix.length + names.length + field.length + 4 > AGENT_PROTOCOL_TEXT_MAX_LENGTH) {
      warnings.push(`${prefix}${names}).`);
      names = '';
    }
    names = names ? `${names}, ${field}` : field;
  }
  if (names) warnings.push(`${prefix}${names}).`);
  return warnings;
}

export type CodexRequestBudget = (request: AgentRequest) => boolean;

export function codexRequestDisplayBudget(context: CodexRuntimeMappingContext, providerRefs: AgentProviderRefs | undefined): CodexRequestBudget {
  return (request) => {
    markCodexProjectedTextTree(request, context.display?.credentials?.values() ?? []);
    const envelope = {
      protocolVersion: AGENT_PROTOCOL_VERSION, type: 'request.opened',
      sessionId: context.sessionId, turnId: context.turnId, occurredAt: context.occurredAt,
      providerRefs, payload: { request },
    };
    return Buffer.byteLength(JSON.stringify(envelope)) <= AGENT_PROTOCOL_EVENT_BYTES_LIMIT
      && (context.display?.publicationBytes?.(envelope) ?? 0) <= AGENT_PROTOCOL_EVENT_BYTES_LIMIT;
  };
}

function mapWording(value: unknown, map: (text: CodexPublishedText, path: string) => unknown, path = '', reserved?: CodexFieldDraft): unknown {
  if (Array.isArray(value)) return value.map((entry, index) => mapWording(entry, map, `${path}[${index}]`, reserved));
  if (value !== null && typeof value === 'object') {
    if (value === reserved) return value;
    if (isCodexPublishedText(value)) return map(value, path);
    return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
      [key, mapWording(entry, map, path ? `${path}.${key}` : key, reserved)]));
  }
  return value;
}

export function renderCodexRequest(request: CodexRequestDraft): AgentRequest {
  // The draft differs from the protocol request only at sourced display leaves.
  return mapWording(request, ({ text }) => text) as AgentRequest;
}

function project(request: CodexRequestDraft, limit: number, mark: boolean, reserved?: CodexFieldDraft): CodexRequestDraft {
  return mapWording(request, (source, field) => {
    if (source.text.length <= limit) return source;
    if (mark) codexPromptFieldEdited(field);
    const bounded = boundCodexText(source, { maxLength: limit, canonical: false, trimEnd: true });
    return bounded?.text ? bounded : codexLiteralText('…');
  }, '', reserved) as CodexRequestDraft;
}

function largestFit(low: number, high: number, fits: (limit: number) => boolean): number {
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

const choices = (field: CodexFieldDraft) => 'options' in field ? field.options.length : 0;
function retainChoices(field: CodexFieldDraft, count: number): CodexFieldDraft {
  if (!('options' in field) || field.options.length <= count) return field;
  const options = field.options.slice(0, count);
  return field.kind === 'multi_select'
    ? { ...field, options, maxSelections: Math.min(field.maxSelections, count) }
    : { ...field, options };
}

type McpFields = Readonly<Record<string, CodexMcpFieldResponse>>;

const minimumChoices = (field: CodexFieldDraft, native?: CodexMcpFieldResponse) =>
  field.kind === 'multi_select' ? Math.max(1, native?.bounds?.minItems ?? 0)
    : field.kind === 'single_select' ? native ? field.options.length : 1 : 0;

function answerable(field: CodexFieldDraft, native?: CodexMcpFieldResponse): boolean {
  return field.kind !== 'multi_select'
    || (native?.bounds?.minItems ?? 0) <= Math.min(field.maxSelections, field.options.length);
}

/** Reserve complete required fields, then fit optional fields with enough choices to send a valid response. */
function fitChoices(request: Extract<CodexRequestDraft, { requestKind: 'elicitation' }>, budget: CodexRequestBudget, mcp?: McpFields, reserved?: CodexFieldDraft) {
  const fields = new Map<string, CodexFieldDraft>();
  if (reserved) fields.set(reserved.fieldId, reserved);
  const fits = () => budget(renderCodexRequest(project({ ...request, fields: [...fields.values()] }, 1, false, reserved)));
  const candidates = request.fields.filter((field) => field.fieldId !== reserved?.fieldId);
  const ordered = [...candidates.filter((field) => field.required), ...candidates.filter((field) => !field.required)];
  let requiredOmitted = false;
  for (const field of ordered) {
    const native = mcp?.[field.fieldId];
    if (answerable(field, native)) {
      fields.set(field.fieldId, field.required ? field : retainChoices(field, minimumChoices(field, native)));
      if (fits()) continue;
      fields.delete(field.fieldId);
    }
    requiredOmitted ||= field.required;
  }
  let omitted = 0;
  for (const field of request.fields) {
    const retained = fields.get(field.fieldId);
    if (!retained) {
      omitted += 1 + choices(field);
      continue;
    }
    const kept = largestFit(choices(retained), choices(field), (count) => {
      fields.set(field.fieldId, retainChoices(field, count));
      return fits();
    });
    fields.set(field.fieldId, retainChoices(field, kept));
    omitted += choices(field) - kept;
  }
  return {
    request: { ...request, fields: request.fields.flatMap((field) => fields.get(field.fieldId) ?? []) },
    omitted,
    requiredOmitted,
  };
}

/** Fit the event with display text shortened before spending any of the native choices. */
export function boundCodexRequestDisplay(request: CodexRequestDraft, budget: CodexRequestBudget, mcp?: McpFields, reserved?: CodexFieldDraft): {
  request: CodexRequestDraft; omitted: number; requiredOmitted: boolean;
} {
  const impossible = request.requestKind === 'elicitation' && request.fields.some((field) => !answerable(field, mcp?.[field.fieldId]));
  const fits = (draft: CodexRequestDraft) => budget(renderCodexRequest(draft));
  if (!impossible && fits(request)) return { request, omitted: 0, requiredOmitted: false };
  const bounded = request.requestKind === 'elicitation' && (impossible || !fits(project(request, 1, false, reserved)))
    ? fitChoices(request, budget, mcp, reserved) : { request, omitted: 0, requiredOmitted: false };
  const limit = largestFit(1, AGENT_PROTOCOL_TEXT_MAX_LENGTH,
    (length) => fits(project(bounded.request, length, false, reserved)));
  return { ...bounded, request: project(bounded.request, limit, true, reserved) };
}
