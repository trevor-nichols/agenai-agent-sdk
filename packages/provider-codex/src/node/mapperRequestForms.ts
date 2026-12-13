// ------------------------------------------------------------------------------------------------
//                mapperRequestForms.ts - Codex MCP elicitation forms as elicitation fields - Dependencies: elicitation, tool approval
// ------------------------------------------------------------------------------------------------

import {
  AGENT_ELICITATION_FIELDS_MAX_LENGTH,
  AGENT_ELICITATION_OPTIONS_MAX_LENGTH,
  AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH,
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH,
  parseAgentRequestFieldId,
} from '@agen-ai/agent-protocol';

import { codexUnlabeledChoice } from './mapperElicitation.js';
import { boundCodexText, codexGuardedText, codexGuardedValue, codexJoinPublishedText, codexLiteralText, codexPromptFieldEdited,
  codexPublishedText, codexQuotedPublishedText, codexSettledPublishedText, codexWithoutCredentials, type CodexPublishedText } from './displayText.js';
import { codexLocalId } from './mapperEvent.js';
import type { CodexMcpFieldResponse, CodexMcpFormProperty, CodexMcpOverflowProperty, CodexProviderRequestContext } from './mapperTypes.js';
import { codexMcpOfferedPersistence, codexMcpPersistenceText, codexMcpUserCancel } from './mcpToolApproval.js';
import { codexMcpChoices } from './nativeMcpChoices.js';
import { codexRecord, type CodexJsonObject, type CodexJsonValue } from './protocol.js';
import { codexMcpFieldBounds } from './requestAnswers.js';
import { boundCodexRequestDisplay, codexChoiceRequestField, codexTextRequestField,
  type CodexChoiceDraft, type CodexFieldDraft, type CodexRequestBudget, type CodexRequestDraft } from './requestDisplay.js';

// ------------------------------------------------------------------------------------------------
//                Choices
// ------------------------------------------------------------------------------------------------

const ACTION_FIELD = 'action';
const CHOICE_LABEL_MAX_LENGTH = 200;

type Choice = CodexChoiceDraft & Readonly<{ nativeLabel?: CodexPublishedText }>;

/** Display text for one raw MCP value, or `undefined` when there is nothing to show. */
function shown(value: unknown, maxLength: number, role: string, editPath = role): CodexPublishedText | undefined {
  const published = codexPublishedText(value, { role, editPath, maxLength, canonical: false });
  return published?.text ? published : undefined;
}

function directLabel(value: CodexPublishedText | undefined, fallback: CodexPublishedText): CodexPublishedText {
  return !value?.text ? fallback
    : boundCodexText(value, { maxLength: CHOICE_LABEL_MAX_LENGTH, canonical: false })!;
}

function choices(schema: CodexJsonObject, path: string): readonly Choice[] {
  return codexMcpChoices(schema).map(({ value, title, index }) => {
    const field = `${path}.options[${index}].label`;
    const titled = typeof title === 'string' && title.length > 0;
    const nativeLabel = titled ? shown(title, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, 'label', field) : undefined;
    const label = directLabel(titled ? nativeLabel : codexGuardedText(value, { role: 'label', editPath: field, maxLength: CHOICE_LABEL_MAX_LENGTH, canonical: false }), codexUnlabeledChoice(index));
    return { value, label, ...(nativeLabel === undefined ? {} : { nativeLabel }) };
  });
}

function projectChoices(
  requestKey: string,
  property: string,
  options: readonly Choice[],
): { readonly options: CodexChoiceDraft[]; readonly responses: Record<string, string> } {
  const responses: Record<string, string> = {};
  const projected = options.slice(0, AGENT_ELICITATION_OPTIONS_MAX_LENGTH).map((option, index) => {
    const value = codexLocalId('request-option', `${requestKey}:${property}:${index + 1}:${option.value}`);
    responses[value] = option.value;
    return { value, label: option.label, ...(option.description === undefined ? {} : { description: option.description }) };
  });
  return { options: projected, responses };
}

/** The protocol's selection bound for a multi-select, narrowed to the property's own `maxItems`. */
function boundedSelections(field: CodexFieldDraft, maxItems: number | undefined): CodexFieldDraft {
  return field.kind === 'multi_select' && maxItems !== undefined && maxItems < field.maxSelections
    ? Object.freeze({ ...field, maxSelections: Math.max(maxItems, 1) })
    : field;
}

type Action = Choice & { reply?: CodexJsonObject };

/** What a prompt that asks for no values offers, the reply a person's cancel sends, and the link it opens. */
type Actions = Readonly<{ offered: readonly Action[]; label: CodexPublishedText; link?: unknown; userCancel?: CodexJsonObject; omitted?: number }>;

const DECLINE: Action = { value: 'decline', label: codexLiteralText('Decline') };
const INSTALL: Action = { value: 'accept', label: codexLiteralText('Install and continue'), description: codexLiteralText('Install this app in your browser, then continue.') };
const ENABLE: Action = { value: 'accept', label: codexLiteralText('Enable and continue'), description: codexLiteralText('Enable this app to use it for the current request, then continue.') };
const OPEN: Action = { value: 'accept', label: codexLiteralText('Open and continue'), description: codexLiteralText('Complete this in your browser, then continue.') };

/**
 * A tool suggestion Codex asks for with `request_plugin_install`, as Codex's client offers it: with an install
 * link, opened and continued or declined, a person's cancel declining it; without one, continued or
 * canceled. Codex reads a suggestion's `_meta.persist` only with a decline, which its client never sends,
 * so no answer offers to remember it.
 */
function suggestionActions(meta: CodexJsonObject): Actions {
  const label = shown(meta.tool_name, CHOICE_LABEL_MAX_LENGTH, 'label') ?? codexLiteralText('Response');
  if (typeof meta.install_url !== 'string') {
    return { label, offered: [
      { value: 'accept', label: codexLiteralText('Continue'), description: codexLiteralText('Continue with this request.'), reply: { action: 'accept', content: {} } },
      { value: 'cancel', label: codexLiteralText('Cancel'), description: codexLiteralText('Cancel this request.') },
    ] };
  }
  const accept = meta.suggest_type === 'install' ? INSTALL : meta.suggest_type === 'enable' ? ENABLE : OPEN;
  return { label, offered: [accept, DECLINE], link: meta.install_url, userCancel: { action: 'decline' } };
}

/**
 * The answers Codex's client offers for a prompt that asks for no values: a link is opened and continued,
 * or declined, a person's cancel declining it; any other prompt but a tool suggestion offers Allow, each
 * remembered answer `_meta.persist` offers, Deny and Cancel.
 */
function actions(params: CodexJsonObject): Actions {
  const meta = codexRecord(params._meta);
  if (params.mode === 'url') {
    return { offered: [{ value: 'accept', label: codexLiteralText('Open and continue') }, DECLINE],
      label: codexLiteralText('Response'), link: params.url, userCancel: { action: 'decline' } };
  }
  if (meta.codex_approval_kind === 'tool_suggestion') return suggestionActions(meta);
  const userCancel = codexMcpUserCancel(params);
  const offered = codexMcpOfferedPersistence(meta);
  const persistence = offered.slice(0, AGENT_ELICITATION_OPTIONS_MAX_LENGTH - 3);
  return { label: codexLiteralText('Response'), omitted: offered.length - persistence.length, ...(userCancel === undefined ? {} : { userCancel }), offered: [
    { value: 'accept', label: codexLiteralText('Allow'), description: codexLiteralText('Allow this request and continue.') },
    ...persistence.map((persist) => {
      const { label, explanation } = codexMcpPersistenceText(persist, 'request');
      return { value: 'accept', label, description: explanation, reply: { action: 'accept', _meta: { persist } } };
    }),
    { value: 'decline', label: codexLiteralText('Deny'), description: codexLiteralText('Decline this request and continue.') },
    { value: 'cancel', label: codexLiteralText('Cancel'), description: codexLiteralText('Cancel this request.'), ...(userCancel === undefined ? {} : { reply: userCancel }) },
  ] };
}

/** Up to the field limit, required properties before optional ones, kept in schema order. */
function offeredProperties(entries: readonly [string, CodexJsonValue][], required: ReadonlySet<string>): typeof entries {
  const ranked = [...entries.filter(([property]) => required.has(property)), ...entries.filter(([property]) => !required.has(property))];
  const offered = new Set(ranked.slice(0, AGENT_ELICITATION_FIELDS_MAX_LENGTH).map(([property]) => property));
  return entries.filter(([property]) => offered.has(property));
}

// ------------------------------------------------------------------------------------------------
//                Form Projection
// ------------------------------------------------------------------------------------------------

export interface CodexMcpFormDetails {
  readonly fields: readonly CodexFieldDraft[];
  readonly providerRequestContext: Pick<CodexProviderRequestContext, 'mcpFields' | 'mcpProperties' | 'userCancel'>;
  readonly previewUrl?: string;
  /** Codex asked for more properties or choices than the direct fields can carry. */
  readonly omitted?: number;
}

/**
 * Every mode is shown: a URL, or a schema without properties, as the answers Codex's client offers; any
 * other schema as its fields, a mode added later included. The complete native schema is retained
 * for fitting and validating the additional answers field.
 */
export function codexMcpElicitationDetails(params: CodexJsonObject, requestKey: string): CodexMcpFormDetails {
  const mcpFields: Record<string, CodexMcpFieldResponse> = {};
  const fields: CodexFieldDraft[] = [];
  const add = (property: string, response: Omit<CodexMcpFieldResponse, 'property'>, field: (fieldId: string) => CodexFieldDraft) => {
    const fieldId = codexLocalId('request-field', `${requestKey}:${property}`);
    mcpFields[fieldId] = { property, ...response };
    fields.push(field(fieldId));
  };
  const schema = codexRecord(params.requestedSchema);
  const properties = codexRecord(schema.properties);
  if (params.mode === 'url' || Object.keys(properties).length === 0) {
    const prompt = actions(params);
    const projected = projectChoices(requestKey, ACTION_FIELD, prompt.offered);
    const replies = Object.fromEntries(projected.options.flatMap(({ value }, index) => {
      const reply = prompt.offered[index]!.reply;
      return reply === undefined ? [] : [[value, reply]];
    }));
    const link = shown(prompt.link, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, 'url');
    add(ACTION_FIELD, { type: 'action', choices: projected.responses, ...(Object.keys(replies).length > 0 ? { replies } : {}) },
      (fieldId) => codexChoiceRequestField({
        fieldId, label: prompt.label, required: true, multiple: false, allowOther: false, options: projected.options,
        ...(link === undefined ? {} : { description: link }),
      }));
    return {
      fields, ...(prompt.omitted ? { omitted: prompt.omitted } : {}), ...(link === undefined ? {} : { previewUrl: link.text }),
      providerRequestContext: { mcpFields, ...(prompt.userCancel === undefined ? {} : { userCancel: prompt.userCancel }) },
    };
  }
  const userCancel = codexMcpUserCancel(params);
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === 'string') : []);
  const entries = Object.entries(properties);
  const offered = offeredProperties(entries, required);
  const native = new Map(entries.map(([property, value], index) => {
    const schema = codexRecord(value);
    const path = `requestedSchema.properties[${index}]`;
    const options = choices(schema, path);
    const titled = typeof schema.title === 'string' && schema.title.length > 0;
    const title = titled ? shown(schema.title, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, 'label', `${path}.title`) : undefined;
    const label = directLabel(titled ? title : codexGuardedText(property, { role: 'label', maxLength: CHOICE_LABEL_MAX_LENGTH, canonical: false }), codexLiteralText('Value'));
    const description = shown(schema.description, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, 'description', `${path}.description`);
    const type = options.length > 0 ? schema.type === 'array' ? 'choices' : 'choice'
      : schema.type === 'boolean' || schema.type === 'number' || schema.type === 'integer' ? schema.type : 'string';
    const bounds = codexMcpFieldBounds(schema);
    const definition: CodexMcpFormProperty = { name: property, type, required: required.has(property),
      values: options.map(({ value }) => value), ...(bounds === undefined ? {} : { bounds }),
      display: { path, ...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }),
        optionLabels: options.map(({ nativeLabel }) => nativeLabel) } };
    return [property, { options, definition, label, description }] as const;
  }));
  const providerRequestContext = {
    mcpFields, ...(userCancel === undefined ? {} : { userCancel }),
    mcpProperties: [...native.values()].map(({ definition }) => definition),
  };
  let omitted = entries.length - offered.length;
  for (const [property, value] of offered) {
    const field = codexRecord(value);
    const { label, description, options } = native.get(property)!;
    const base = { label, required: required.has(property), ...(description === undefined ? {} : { description }) };
    const bounds = codexMcpFieldBounds(field);
    const bounded = bounds === undefined ? {} : { bounds };
    omitted += Math.max(0, options.length - AGENT_ELICITATION_OPTIONS_MAX_LENGTH);
    if (options.length > 0) {
      const multiple = field.type === 'array';
      const projected = projectChoices(requestKey, property, options);
      add(property, { type: multiple ? 'choices' : 'choice', choices: projected.responses, ...bounded },
        (fieldId) => boundedSelections(codexChoiceRequestField({
          ...base, fieldId, multiple, allowOther: false, options: projected.options,
        }), bounds?.maxItems));
    } else if (field.type === 'boolean') {
      add(property, { type: 'boolean' }, (fieldId) => ({
        fieldId: parseAgentRequestFieldId(fieldId), ...base, kind: 'boolean' as const, sensitivity: 'ordinary' as const,
      }));
    } else {
      const type = field.type === 'number' || field.type === 'integer' ? field.type : 'string';
      const maxLength = type === 'string' && bounds?.maxLength !== undefined
        ? Math.min(Math.max(bounds.maxLength, 1), AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH)
        : undefined;
      add(property, { type, ...bounded }, (fieldId) => codexTextRequestField({
        ...base, fieldId, ...(maxLength === undefined ? {} : { maxLength }),
      }));
    }
  }
  return { fields, providerRequestContext, ...(omitted ? { omitted } : {}) };
}

/** The protocol needs a field even when every native property is too large to present. */
export function codexUnavailableMcpForm(requestKey: string, canSubmit: boolean) {
  const fieldId = codexLocalId('request-field', `${requestKey}:unavailable-form`);
  const field = codexChoiceRequestField({
    fieldId, label: codexLiteralText('This form exceeds the display limits'), required: !canSubmit, multiple: false, allowOther: false,
    options: [...(canSubmit ? [{ value: 'accept', label: codexLiteralText('Submit without answers') }] : []),
      { value: 'cancel', label: codexLiteralText('Cancel request') }],
  });
  const mcpFields: Readonly<Record<string, CodexMcpFieldResponse>> = {
    [fieldId]: { property: ACTION_FIELD, type: 'action', choices: { cancel: 'cancel', ...(canSubmit ? { accept: 'accept' } : {}) },
      ...(canSubmit ? { replies: { accept: { action: 'accept', content: {} } } } : {}) },
  };
  return { field, mcpFields };
}

type FormRequest = Extract<CodexRequestDraft, { requestKind: 'elicitation' }>;

const FORM_TYPES = { string: 'string', number: 'number', integer: 'integer', boolean: 'boolean', choice: 'enum string', choices: 'array of enum strings' } as const;

function overflowDescription(
  properties: readonly (readonly [string, CodexMcpOverflowProperty, CodexMcpFormProperty['display']])[],
): { value: CodexPublishedText; omitted: readonly string[] } {
  const structural = [
    'Enter a JSON object. Omit optional properties you leave unanswered.',
    ...properties.map(([key, field]) => `${JSON.stringify(key)}: ${FORM_TYPES[field.type]} (${field.required ? 'required' : 'optional'})${field.bounds ? ` ${JSON.stringify(field.bounds)}` : ''}`),
    ...properties.flatMap(([key, field]) =>
      field.values.length > 0 ? [`${JSON.stringify(key)} values: ${JSON.stringify(Object.keys(field.choiceAliases))}`] : []),
  ].join('\n');
  const bound = { maxLength: AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, canonical: false } as const;
  const unchanged = boundCodexText(codexGuardedValue(structural), bound)!;
  const omitted: string[] = unchanged.truncated ? ['additional_answers.description'] : [];
  let value = unchanged;
  const include = (line: CodexPublishedText, field: string) => {
    const next = codexSettledPublishedText(codexJoinPublishedText(value, '\n', line));
    if (unchanged.truncated || next.text.length > bound.maxLength) omitted.push(field);
    else value = next;
  };
  for (const [key, field, display] of properties) {
    const property = codexGuardedValue(JSON.stringify(key));
    if (display.title !== undefined) include(codexJoinPublishedText(property, ' title: ', codexQuotedPublishedText(display.title)), `${display.path}.title`);
    if (display.description !== undefined) include(codexJoinPublishedText(property, ' description: ', codexQuotedPublishedText(display.description)), `${display.path}.description`);
    const aliases = new Map(Object.entries(field.choiceAliases).map(([shown, native]) => [native, shown]));
    display.optionLabels.forEach((label, index) => {
      if (label === undefined) return;
      const value = aliases.get(field.values[index]!);
      include(codexJoinPublishedText(property, ' option ', codexGuardedValue(JSON.stringify(value) ?? 'undefined'), ': ', codexQuotedPublishedText(label)),
        `${display.path}.options[${index}].label`);
    });
  }
  return { value, omitted };
}

function markDirectWording(request: CodexRequestDraft, context: CodexProviderRequestContext): void {
  if (request.requestKind !== 'elicitation' || !context.mcpProperties) return;
  const native = new Map(context.mcpProperties.map(({ name, display }) => [name, display]));
  for (const field of request.fields) {
    const property = context.mcpFields?.[field.fieldId]?.property;
    const wording = property === undefined ? undefined : native.get(property);
    if (!wording) continue;
    if (wording.title !== undefined && wording.title.text.length > CHOICE_LABEL_MAX_LENGTH) {
      codexPromptFieldEdited(`${wording.path}.title`);
    }
    if (!('options' in field)) continue;
    for (let index = 0; index < field.options.length; index++) {
      const label = wording.optionLabels[index];
      if (label !== undefined && label.text.length > CHOICE_LABEL_MAX_LENGTH) {
        codexPromptFieldEdited(`${wording.path}.options[${index}].label`);
      }
    }
  }
}

/** Preserve the count overflow and any required properties that cannot use their own public field. */
export function fitCodexMcpForm(request: FormRequest, budget: CodexRequestBudget, context: CodexProviderRequestContext):
ReturnType<typeof boundCodexRequestDisplay> & Pick<CodexProviderRequestContext, 'mcpOverflow'> {
  const initial = boundCodexRequestDisplay(request, budget, context.mcpFields);
  const native = context.mcpProperties;
  if (!native || (native.length <= AGENT_ELICITATION_FIELDS_MAX_LENGTH && !initial.requiredOmitted)) {
    markDirectWording(initial.request, context);
    return initial;
  }

  const reserve = codexTextRequestField({ fieldId: codexLocalId('request-field', `${request.requestId}:additional-answers`),
    label: codexLiteralText('Additional answers'), required: false, multiline: true });
  const ranked = [...request.fields.filter((field) => field.required), ...request.fields.filter((field) => !field.required)];
  const direct = new Set(ranked.slice(0, AGENT_ELICITATION_FIELDS_MAX_LENGTH - 1).map((field) => field.fieldId));
  let fitting = boundCodexRequestDisplay({ ...request, fields: [...request.fields.filter((field) => direct.has(field.fieldId)), reserve] },
    budget, context.mcpFields, reserve);
  let omitted = fitting.omitted + request.fields.filter((field) => !direct.has(field.fieldId))
    .reduce((count, field) => count + 1 + ('options' in field ? field.options.length : 0), 0);
  while (fitting.request.requestKind === 'elicitation') {
    const fields = fitting.request.fields;
    const names = new Set(fields.flatMap((field) => context.mcpFields?.[field.fieldId]?.property ?? []));
    const overflow = native.filter((field) => !names.has(field.name));
    const projected = overflow.map(({ display, ...field }) => {
      const key = codexWithoutCredentials(field.name) === field.name
        ? field.name : codexLocalId('request-property', `${request.requestId}:${field.name}`);
      const choiceAliases = Object.fromEntries(field.values.map((value, index) => [
        codexWithoutCredentials(value) === value ? value : codexLocalId('request-option', `${request.requestId}:${field.name}:${index + 1}:${value}`),
        value,
      ]));
      return [key, { ...field, choiceAliases }, display] as const;
    });
    const description = overflowDescription(projected);
    const additional = { ...reserve, required: overflow.some((field) => field.required), description: description.value };
    fitting = boundCodexRequestDisplay({ ...fitting.request, fields: fields.map((field) => field.fieldId === reserve.fieldId ? additional : field) },
      budget, context.mcpFields, additional);
    omitted += fitting.omitted;
    if (fitting.request.requestKind === 'elicitation' && fitting.request.fields.length === fields.length) {
      codexPromptFieldEdited('additional_answers');
      description.omitted.forEach(codexPromptFieldEdited);
      markDirectWording(fitting.request, context);
      const properties = Object.fromEntries(projected.map(([key, field]) => [key, field]));
      return { ...fitting, omitted, mcpOverflow: { fieldId: reserve.fieldId, properties } };
    }
  }
  markDirectWording(initial.request, context);
  return initial;
}
