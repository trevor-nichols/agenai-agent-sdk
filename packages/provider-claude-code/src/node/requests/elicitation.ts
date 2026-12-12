// ------------------------------------------------------------------------------------------------
//                elicitation.ts - MCP elicitation through onElicitation (D4 of MS011)
// ------------------------------------------------------------------------------------------------
// Every field of the MCP elicitation schema reaches the application with its optionality, in Claude's
// order, read the way Claude Code's own form reads it: a string `enum` (labels from `enumNames`) or a
// titled `oneOf` (`const` + `title`) is a single select; an array whose `items` hold an `enum` or a
// titled `anyOf` is a multi select answered with an array; a boolean is a boolean. Numbers, integers
// and other strings (formats included) are text fields whose description states Claude's own rule,
// checked on the reply with Claude's own message (the reply is refused and the request stays open, as
// Claude's form keeps the field open). Choice values are aliases of Claude's values and map back
// exactly; titles pass the display policy, while a property key or an untitled enum value shown as a
// label is an identifier and stays verbatim. Other accepts multiple choices when a select exceeds
// the protocol limit. Overflow properties share one JSON text field. A URL elicitation becomes a
// confirmation with the URL in its prompt. Without an answer Claude gets its default decline.

import {
  AGENT_ELICITATION_FIELDS_MAX_LENGTH, AGENT_ELICITATION_OPTIONS_MAX_LENGTH, AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH,
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, AGENT_PROTOCOL_TEXT_MAX_LENGTH, parseAgentRequestFieldId,
  type AgentElicitationAnswer, type AgentElicitationField, type AgentError, type AgentRequest,
} from '@agen-ai/agent-protocol';

import type { ClaudeCodeDraft } from '../credentials.js';
import { claudeCodeError } from '../errors.js';
import {
  nativeCount, nativeRecord, nativeString, nativeStrings,
  type ClaudeCodeElicitationRequest, type ClaudeCodeElicitationResult, type NativeRecord,
} from '../sdk/contracts.js';
import { claudeCodeJoinedParts, type ClaudeCodeRequestBuilder, type ClaudeCodeRequestDisplay } from './contracts.js';
import { claudeCodeMcpChoices, claudeCodeMcpOtherChoices, claudeCodeMcpOtherInstructions, type ClaudeCodeMcpChoice } from './elicitationChoices.js';
import { claudeCodeMcpValueViolation, finite, format, numberRule, plural } from './elicitationRules.js';
import { claudeCodeJoinFitted, claudeCodeNonEmpty, claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';

type Kind = 'text' | 'number' | 'integer' | 'boolean' | 'single' | 'multi' | 'rest';

interface FormField {
  readonly key: string;
  readonly kind: Kind;
  readonly label: ClaudeCodeFitted;
  readonly schema: NativeRecord;
  readonly required: boolean;
  readonly choices: readonly ClaudeCodeMcpChoice[];
  /** Properties past the protocol's field limit, answered together as one JSON object: Claude's key, its schema, the key as shown. */
  readonly rest: readonly Readonly<{ key: string; required: boolean; schema: NativeRecord; shown: ClaudeCodeFitted }>[];
  readonly field: ClaudeCodeDraft<AgentElicitationField>;
}

type Outcome = Readonly<{ value: unknown }> | Readonly<{ refused: AgentError }> | undefined;

function rules(kind: Kind, schema: NativeRecord): readonly string[] {
  if (kind === 'number' || kind === 'integer') return [numberRule(schema, kind === 'integer')];
  if (kind === 'multi') {
    const minimum = nativeCount(schema.minItems);
    const maximum = nativeCount(schema.maxItems);
    return [
      ...(minimum ? [`Select at least ${plural(minimum, 'item')}`] : []),
      ...(maximum === undefined ? [] : [`Select at most ${plural(maximum, 'item')}`]),
    ];
  }
  if (kind !== 'text') return [];
  const minimum = nativeCount(schema.minLength);
  const maximum = nativeCount(schema.maxLength);
  return [
    ...(minimum !== undefined ? [`Must be at least ${plural(minimum, 'character')}`] : []),
    ...(maximum !== undefined ? [`Must be at most ${plural(maximum, 'character')}`] : []),
    ...(format(schema) ? [format(schema)![1]] : []),
  ];
}

function formField(key: string, schema: NativeRecord, required: boolean, index: number, display: ClaudeCodeRequestDisplay): FormField {
  const path = `fields[${index}]`;
  const title = nativeString(schema.title);
  const label = (title === undefined ? display.structural(key, { maximum: 200, field: `${path}.label` })
    : display.text(title, 'elicitation.label', `${path}.label`)) || claudeCodeProviderFitted(`Field ${index + 1}`);
  const { multi, choices } = claudeCodeMcpChoices(schema, path, display);
  const kind: Kind = choices.length > 0 ? (multi ? 'multi' : 'single')
    : schema.type === 'boolean' ? 'boolean' : schema.type === 'number' ? 'number' : schema.type === 'integer' ? 'integer' : 'text';
  const visible = choices.slice(0, AGENT_ELICITATION_OPTIONS_MAX_LENGTH).map(({ value, label: choice }) => ({ value, label: choice }));
  const overflow = choices.length > visible.length;
  if (overflow) display.mark(`${path}.options`);
  // A required protocol multi-select cannot submit an empty values array without Other.
  const allowEmpty = kind === 'multi' && required && !nativeCount(schema.minItems);
  const description = claudeCodeNonEmpty(display.compose([claudeCodeMcpOtherInstructions(choices, multi, allowEmpty),
    [{ raw: nativeString(schema.description), role: 'elicitation.description' }], ...rules(kind, schema).map((rule) => [rule])],
  '\n', AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, `${path}.description`));
  const base = {
    fieldId: parseAgentRequestFieldId(`field-${index + 1}`), label, required, sensitivity: 'ordinary' as const,
    ...(description ? { description } : {}),
  };
  if (kind === 'text' && (nativeCount(schema.maxLength) ?? 0) > AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH) display.mark(`${path}.maxLength`);
  const maxLength = kind === 'text' ? Math.min(Math.max(nativeCount(schema.maxLength) ?? AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH, 1),
    AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH) : AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH;
  const field: ClaudeCodeDraft<AgentElicitationField> = kind === 'boolean' ? { ...base, kind: 'boolean' }
    : kind === 'single' ? { ...base, kind: 'single_select', options: visible, allowOther: overflow }
      : kind === 'multi' ? {
        ...base, kind: 'multi_select', options: visible, allowOther: overflow || allowEmpty,
        maxSelections: Math.max(1, Math.min(nativeCount(schema.maxItems) ?? choices.length, visible.length)),
      } : { ...base, kind: 'text', multiline: false, maxLength };
  return { key, kind, label, schema, required, choices, rest: [], field };
}

function restField(properties: readonly (readonly [string, NativeRecord])[], required: ReadonlySet<string>, index: number,
  display: ClaudeCodeRequestDisplay): FormField {
  const path = `fields[${index}]`;
  display.mark('fields');
  const rest = properties.map(([key, schema]) => ({ key, required: required.has(key), schema, shown: display.structural(key) ?? claudeCodeProviderFitted('field') }));
  const listed = claudeCodeJoinedParts(rest.map((entry) => [{ structural: entry.key }, ...(entry.required ? [' (required)'] : [])]), ', ');
  return {
    key: '', kind: 'rest', label: claudeCodeProviderFitted('More fields'), schema: {}, required: rest.some((entry) => entry.required), choices: [], rest,
    field: {
      fieldId: parseAgentRequestFieldId(`field-${index + 1}`), kind: 'text', label: claudeCodeProviderFitted('More fields'), multiline: true,
      maxLength: AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH, required: rest.some((entry) => entry.required), sensitivity: 'ordinary',
      description: display.compose([['One JSON object with these fields: ', ...listed]], '', AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, `${path}.description`),
    },
  };
}

function outcome(entry: FormField, answer: AgentElicitationAnswer | undefined): Outcome {
  /** Claude's rule, after the field's label (and an overflow property's shown key). */
  const refuse = (rule: string, property?: ClaudeCodeFitted): Outcome => ({ refused: claudeCodeError('claude_code_elicitation_answer_invalid',
    claudeCodeJoinFitted(entry.label, ': ', ...(property ? [property, ': '] : []), rule), 'invalid_request') });
  const choice = (value: string) => entry.choices.find((candidate) => candidate.value === value)?.native;
  if (!answer) return undefined;
  if (entry.kind === 'boolean') return answer.kind === 'boolean' ? { value: answer.value } : undefined;
  if (entry.kind === 'single' && answer.kind === 'single_select') {
    if (answer.other !== undefined) {
      const natives = claudeCodeMcpOtherChoices(entry.choices, answer.other);
      return natives?.length === 1 ? { value: natives[0] } : refuse("Must be one of Claude Code's choices");
    }
    const native = answer.value === undefined ? undefined : choice(answer.value);
    return native === undefined ? undefined : { value: native };
  }
  if (entry.kind === 'multi' && answer.kind === 'multi_select') {
    const visible = answer.values.map(choice);
    const other = claudeCodeMcpOtherChoices(entry.choices, answer.other);
    if (!other || visible.some((value) => value === undefined)) return refuse("Must be one of Claude Code's choices");
    const natives = [...visible, ...other];
    const minimum = nativeCount(entry.schema.minItems);
    const maximum = nativeCount(entry.schema.maxItems);
    if (minimum && natives.length < minimum) return refuse(`Select at least ${plural(minimum, 'item')}`);
    if (maximum !== undefined && natives.length > maximum) return refuse(`Select at most ${plural(maximum, 'item')}`);
    return { value: natives };
  }
  if (answer.kind !== 'text') return undefined;
  if (entry.kind === 'rest') {
    let parsed: unknown;
    try { parsed = answer.value.trim() === '' ? {} : JSON.parse(answer.value); } catch { parsed = undefined; }
    const record = nativeRecord(parsed);
    if (parsed !== record || entry.rest.some((field) => field.required && !Object.hasOwn(record, field.key))) return refuse('Must be one JSON object holding every required field');
    const answered = entry.rest.filter((field) => Object.hasOwn(record, field.key));
    for (const field of answered) {
      const violation = claudeCodeMcpValueViolation(field.schema, record[field.key]);
      if (violation) return refuse(violation, field.shown);
    }
    return { value: Object.fromEntries(answered.map((field) => [field.key, record[field.key]])) };
  }
  if (entry.kind === 'number' || entry.kind === 'integer') {
    const rule = numberRule(entry.schema, entry.kind === 'integer');
    if (answer.value.trim() === '') return entry.required ? refuse(rule) : undefined;
    const value = Number(answer.value);
    const minimum = finite(entry.schema.minimum);
    const maximum = finite(entry.schema.maximum);
    const valid = Number.isFinite(value) && (entry.kind === 'number' || Number.isInteger(value))
      && (minimum === undefined || value >= minimum) && (maximum === undefined || value <= maximum);
    return valid ? { value } : refuse(rule);
  }
  const minimum = nativeCount(entry.schema.minLength);
  if (minimum !== undefined && answer.value.length < minimum) return refuse(`Must be at least ${plural(minimum, 'character')}`);
  const check = format(entry.schema);
  if (check && answer.value !== '' && !check[0].safeParse(answer.value).success) return refuse(check[1]);
  return { value: answer.value };
}

export function claudeCodeElicitationDecline(): ClaudeCodeElicitationResult {
  return { action: 'decline' };
}

export function claudeCodeElicitationBuilder(native: ClaudeCodeElicitationRequest): ClaudeCodeRequestBuilder<ClaudeCodeElicitationResult> {
  return (context) => {
    const { display } = context;
    const schema = nativeRecord(native.requestedSchema);
    const properties = Object.entries(nativeRecord(schema.properties)).map(([key, value]) => [key, nativeRecord(value)] as const);
    const required = new Set(nativeStrings(schema.required));
    const url = native.mode === 'url' ? native.url : undefined;
    const overflow = properties.length > AGENT_ELICITATION_FIELDS_MAX_LENGTH;
    const shown = overflow ? properties.slice(0, AGENT_ELICITATION_FIELDS_MAX_LENGTH - 1) : properties;
    const fields: FormField[] = url !== undefined ? [] : [
      ...shown.map(([key, value], index) => formField(key, value, required.has(key), index, display)),
      ...(overflow ? [restField(properties.slice(shown.length), required, shown.length, display)] : []),
    ];
    // Claude's message, or the server's name when there is none: each shown once and composed with the rest within the bound.
    const message = display.text(native.message, 'request.prompt', 'prompt');
    const server = message === undefined ? display.text(native.serverName, 'serverName', 'prompt') : undefined;
    const prompt = display.compose([
      [{ raw: native.title, role: 'request.prompt' }],
      message !== undefined ? [{ raw: native.message, role: 'request.prompt', shown: message }]
        : server !== undefined ? [{ raw: native.serverName, role: 'serverName', shown: server }, ' asks for input.'] : ['An MCP server asks for input.'],
      [{ raw: native.description, role: 'request.prompt' }],
      ...(url === undefined ? [] : [[{ raw: url, role: 'request.prompt' } as const]]),
    ], '\n', AGENT_PROTOCOL_TEXT_MAX_LENGTH, 'prompt');
    const confirm = url !== undefined || fields.length === 0;
    const request: ClaudeCodeDraft<AgentRequest> = {
      requestKind: 'elicitation', requestId: context.requestId,
      prompt,
      fields: !confirm ? fields.map((entry) => entry.field) : [{
        fieldId: parseAgentRequestFieldId('opened'), kind: 'confirmation', required: true, sensitivity: 'ordinary',
        ...(url !== undefined ? { label: claudeCodeProviderFitted('Done in the browser'), confirmLabel: claudeCodeProviderFitted('I finished in the browser') } : { label: claudeCodeProviderFitted('Accept'), confirmLabel: claudeCodeProviderFitted('Accept') }),
      }],
    };
    return {
      request,
      before: [],
      reply(resolution) {
        if (resolution.requestKind !== 'elicitation') {
          return { refused: claudeCodeError('claude_code_resolution_kind_mismatch', 'This Claude Code request is an elicitation.', 'invalid_request') };
        }
        if (resolution.disposition === 'canceled') return { action: 'cancel' };
        if (url !== undefined) return { action: 'accept' };
        if (confirm) {
          const answer = resolution.answers.find((candidate) => candidate.fieldId === 'opened');
          return answer?.kind === 'confirmation' && answer.confirmed ? { action: 'accept', content: {} } : { action: 'decline' };
        }
        const content: [string, unknown][] = [];
        for (const entry of fields) {
          const result = outcome(entry, resolution.answers.find((candidate) => candidate.fieldId === entry.field.fieldId));
          if (result && 'refused' in result) return result;
          if (result && entry.kind === 'rest') content.push(...Object.entries(result.value as object));
          else if (result) content.push([entry.key, result.value]);
        }
        return { action: 'accept', content: Object.fromEntries(content) as never };
      },
    };
  };
}
