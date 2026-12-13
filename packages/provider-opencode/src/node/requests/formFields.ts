// ------------------------------------------------------------------------------------------------
//                formFields.ts - Each OpenCode form field as the closest faithful elicitation field, answered in OpenCode's type
// ------------------------------------------------------------------------------------------------

import {
  AGENT_ELICITATION_OPTIONS_MAX_LENGTH,
  AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH,
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH,
  parseAgentRequestFieldId,
  type AgentElicitationAnswer,
  type AgentElicitationField,
  type AgentRequestChoice,
  type AgentRequestId,
} from '@agen-ai/agent-protocol';

import type { OpenCodeDisplay } from '../displayText.js';
import { nativeRecord, openCodeLocalId } from '../events/types.js';
import type { OpenCodeDraft } from '../fittedPositions.js';
import type { OpenCodeFittedText } from '../fittedText.js';
import { type OpenCodeNative, openCodeNativeString, openCodeProviderText, type OpenCodeRawText } from '../raw.js';
import { OPENCODE_FORM_FIELD } from '../tolerance.js';
import { openCodeComposedText, openCodeFormProse, openCodeRequestText, openCodeStructuralText, type OpenCodeComposedText,
  type OpenCodeStructuralPiece,
  type OpenCodeRequestChange, type OpenCodeTextPiece } from './displayMark.js';
import { openCodeFormCondition, openCodeFormCount, openCodeFormNumber } from './formAnswer.js';
import type { OpenCodeFormValue } from './types.js';

type Native = Readonly<Record<string, OpenCodeNative | undefined>>;
export type OpenCodeNativeFormField = Native & Readonly<{ key: OpenCodeRawText }>;

interface FormPresentation {
  readonly native: OpenCodeNativeFormField;
  /**
   * Who wrote the form's choice values: OpenCode or the server it relays (an MCP elicitation's `const`), structure kept
   * verbatim; the model (OpenCode's question tool), text routed through local ids, OpenCode's value kept for the answer;
   * or anyone else (a plugin or an API client creating a form), failing closed: its keys too travel as local ids.
   */
  readonly authored: 'model' | 'harness' | 'other';
  /** The name a native key travels under in the JSON answer: the key itself, or its local id for `other`. */
  readonly keyOf?: (key: string) => string;
  readonly index: number;
  readonly display: OpenCodeDisplay;
  readonly fields: readonly Native[];
  readonly changes: OpenCodeRequestChange[];
}

interface FormProse {
  readonly value: OpenCodeNative | OpenCodeComposedText | undefined;
  readonly context: string;
  readonly part: string;
}

interface OpenCodeCarriedField {
  readonly required: boolean;
  readonly structure: OpenCodeFittedText;
  readonly prose: readonly Readonly<{ name: readonly OpenCodeStructuralPiece[]; piece: FormProse }>[];
  readonly decode: (value: OpenCodeFormValue) => OpenCodeFormValue;
}

/** One OpenCode field as the application is asked it, and the value OpenCode's answer carries for each answer (none: undefined). */
export interface OpenCodeFormField {
  readonly key: string;
  readonly field: OpenCodeDraft<AgentElicitationField>;
  readonly encode: (answer: AgentElicitationAnswer) => OpenCodeFormValue | undefined;
}

/** The protocol's bound on a field's and a choice's label. */
const LABEL_MAX = 200;
const SUMMARY_MAX = AGENT_PROTOCOL_SUMMARY_MAX_LENGTH;
/** OpenCode's TUI wording for each string format (`packages/tui/src/util/form.ts`). */
const FORMATS: Readonly<Record<string, string>> = { email: 'An email address.', uri: 'A URL.', date: 'A date (YYYY-MM-DD).', 'date-time': 'A date and time.' };

/** A value as OpenCode's TUI shows it: a choice by its label, a boolean as Yes or No. */
function shownValue(field: Native | undefined, value: OpenCodeNative | undefined): OpenCodeRawText {
  if (typeof value === 'boolean') return openCodeProviderText(value ? 'Yes' : 'No');
  const option = (Array.isArray(field?.options) ? field.options : []).map(nativeRecord).find((candidate) => candidate?.value === value);
  return typeof option?.label === 'string' && option.label ? option.label : openCodeNativeString(value);
}

/**
 * What OpenCode's form says about a field that the protocol has no place for, as sentences of the provider's words and
 * OpenCode's own strings, each a value of its own: it ends where it ends, whatever the sentence adds after it.
 */
function constraintsOf(field: Native, type: string, fields: readonly Native[], overflow: number, carrier: boolean,
  keyOf: (key: string) => string = (key) => key): OpenCodeTextPiece[][] {
  const sentences: OpenCodeTextPiece[][] = [];
  const minimum = openCodeFormNumber(field.minimum);
  const maximum = openCodeFormNumber(field.maximum);
  if (type === 'number' || type === 'integer') {
    const range = minimum !== undefined && maximum !== undefined ? ` from ${minimum} to ${maximum}`
      : minimum !== undefined ? ` of at least ${minimum}` : maximum !== undefined ? ` of at most ${maximum}` : '';
    sentences.push([`${type === 'integer' ? 'An integer' : 'A number'}${range}.`]);
  }
  if (typeof field.format === 'string' && Object.hasOwn(FORMATS, field.format)) sentences.push([FORMATS[field.format]!]);
  const minLength = openCodeFormCount(field.minLength) ?? 0;
  if (minLength > 0) sentences.push([`At least ${minLength} characters.`]);
  const maxLength = openCodeFormCount(field.maxLength);
  if (carrier && maxLength !== undefined) sentences.push([`At most ${maxLength} characters.`]);
  const minItems = openCodeFormCount(field.minItems) ?? 0;
  if (minItems > 0) sentences.push([`Choose at least ${minItems}.`]);
  const maxItems = openCodeFormCount(field.maxItems);
  if (carrier && maxItems !== undefined) sentences.push([`Choose at most ${maxItems}.`]);
  if (overflow > 0) sentences.push([`OpenCode offers ${overflow} more choices than can be listed; give one as your own answer.`]);
  if (typeof field.pattern === 'string') sentences.push(['Must match pattern: ', { native: field.pattern }]);
  if (field.when !== undefined) {
    const conditions = Array.isArray(field.when) ? field.when.map((entry) => openCodeFormCondition(entry, fields)) : [undefined];
    const known = conditions.filter((condition) => condition !== undefined);
    if (known.length !== conditions.length) sentences.push(['OpenCode decides whether this field applies.']);
    else if (known.length > 0) {
      const clauses = known.flatMap(({ key, op, value, target }, index): OpenCodeTextPiece[] => {
        const name = carrier ? keyOf(key) : [target.title, target.description, key].find((text) => typeof text === 'string' && text);
        const multiple = target.type === 'multiselect';
        const verb = op === 'eq' ? (multiple ? 'includes' : 'is') : multiple ? 'does not include' : 'is not';
        return [index ? ' and “' : '“', { native: String(name) }, `” ${verb} “`, { native: carrier ? String(value) : shownValue(target, value) }, '”'];
      });
      sentences.push(['Asked only when ', ...clauses, '.']);
    }
  }
  if (type === 'external') sentences.push(['Open or copy the URL, complete the external action, then confirm.']);
  return sentences;
}

/** Sentences as one text, a line each. */
const lines = (sentences: readonly OpenCodeTextPiece[][]): OpenCodeTextPiece[] => sentences.flatMap((sentence, index) => (index ? ['\n', ...sentence] : sentence));

function suggestedValues(field: Native): OpenCodeRawText[] {
  if (field.default === undefined) return [];
  const values = Array.isArray(field.default) ? field.default : [field.default];
  return values.map((value) => shownValue(field, value));
}

function formOptions(field: Native, type: string): readonly OpenCodeNative[] | undefined {
  return Array.isArray(field.options) && field.options.length > 0 && (type === 'string' || type === 'multiselect') ? field.options : undefined;
}

function readableOptions(options: readonly OpenCodeNative[], part: string, changes: OpenCodeRequestChange[]) {
  return options.flatMap((entry, index) => {
    const option = nativeRecord(entry);
    const name = `${part}.options[${index}]`;
    if (typeof option?.value === 'string') return [{ option: { value: option.value, label: option.label, description: option.description }, index, name }];
    changes.push({ part: name, change: 'unreadable' });
    return [];
  });
}

/** Readable options keep their raw values and positions, even if another option is unreadable. */
function choicesOf(options: readonly OpenCodeNative[], input: FormPresentation, part: string, limit: number) {
  const { display, changes } = input;
  const values = new Map<string, string>();
  const choices: OpenCodeDraft<AgentRequestChoice>[] = [];
  const prose = openCodeFormProse(display, changes);
  for (const { option, index, name } of readableOptions(options, part, changes)) {
    if (choices.length >= limit) {
      changes.push({ part: name, change: 'truncated' });
      continue;
    }
    const alias = `choice-${index + 1}`;
    values.set(alias, option.value);
    // A harness's value is structure, never shown to the policy: a refused label falls back to the fixed one.
    const label = prose(option.label, LABEL_MAX, 'question.option.label', `${name}.label`)
      ?? (input.authored !== 'harness' ? prose(option.value, LABEL_MAX, 'question.option.label', `${name}.value`) : undefined)
      ?? openCodeRequestText(display, `Choice ${index + 1}`);
    const description = prose(option.description, SUMMARY_MAX, 'question.option.description', `${name}.description`);
    choices.push({ value: alias, label, ...(description ? { description } : {}) });
  }
  return choices.length ? { values, choices } : undefined;
}

/** A field that applies under conditions is required only after OpenCode's condition is evaluated. */
export function openCodeFormFieldRequired(field: Native): boolean {
  const conditional = field.when !== undefined && (!Array.isArray(field.when) || field.when.length > 0);
  return (field.type === 'external' || field.required === true) && !conditional;
}

function presentation(input: FormPresentation) {
  const { native: field, display, changes, index } = input;
  const part = `fields[${index}]`;
  const prose = openCodeFormProse(display, changes);
  if (field.options !== undefined && !Array.isArray(field.options)) changes.push({ part: `${part}.options`, change: 'unreadable' });
  const type = OPENCODE_FORM_FIELD.read(field.type);
  const options = formOptions(field, type);
  const limit = AGENT_ELICITATION_OPTIONS_MAX_LENGTH;
  const set = options ? choicesOf(options, input, part, limit) : undefined;
  const overflow = options ? Math.max(0, options.length - limit) : 0;
  const titled = prose(field.title, LABEL_MAX, 'question.field.label', `${part}.title`);
  // OpenCode's TUI labels a field by its title, else its key (`packages/tui/src/util/form.ts`): that key is display text.
  const label = titled ?? prose(field.key, LABEL_MAX, 'question.field.label', `${part}.key`) ?? openCodeRequestText(display, `Field ${index + 1}`);
  const url = type === 'external' ? prose(field.url, SUMMARY_MAX, 'question.field.url', `${part}.url`) : undefined;
  const constraints = constraintsOf(field, type, input.fields, overflow, false);
  let room = SUMMARY_MAX - (url ? url.text.length + 1 : 0);
  const details = (value: OpenCodeNative | OpenCodeComposedText | undefined, context: string, location: string) => {
    const text = prose(value, room, context, `${part}.${location}`);
    if (text) room -= text.text.length + 1;
    return text;
  };
  const { settleValue } = display.credentials;
  const hint = details(openCodeComposedText(lines(constraints), settleValue), 'question.field.hint', 'hint');
  const suggested = field.default === undefined ? undefined : details(openCodeComposedText(["OpenCode's suggested answer: ",
    ...suggestedValues(field).flatMap((value, index) => (index ? [', ', { native: value }] : [{ native: value }])), '.'], settleValue), 'question.field.hint', 'hint');
  const placeholder = details(field.placeholder, 'question.field.placeholder', 'placeholder');
  const own = prose(field.description, room, 'question.field.description', `${part}.description`);
  const description = [field.description === field.title && own?.text === titled?.text ? undefined : own, url, placeholder, hint, suggested]
    .reduce<OpenCodeFittedText | undefined>((text, entry) =>
      entry === undefined ? text : text === undefined ? entry : display.compose`${text}\n${entry}`, undefined);
  return { type, options, set, label, description };
}

/** A JSON answer's structure is atomic. Its native prose is fitted only after the answerable fields are known. */
export function openCodeFormCarrierEntry(input: FormPresentation, key: string): OpenCodeCarriedField {
  const { native: field, display, index, changes } = input;
  const part = `fields[${index}]`;
  const type = OPENCODE_FORM_FIELD.read(field.type);
  if (field.options !== undefined && !Array.isArray(field.options)) changes.push({ part: `${part}.options`, change: 'unreadable' });
  const choices = readableOptions(formOptions(field, type) ?? [], part, changes);
  // A harness's choice is offered by its own value; any other by its local id, the one the field's direct form uses.
  const offered = new Map(choices.map(({ option, index }) => [option.value, input.authored === 'harness' ? option.value : `choice-${index + 1}`]));
  const native = new Map([...offered].map(([value, shown]) => [shown, value]));
  const values = [...new Set(offered.values())];
  const name = { name: key };
  // The label is display text, as in the field's direct form: its title, else its native key (`key` may be a local id).
  const titled = typeof field.title === 'string' && field.title !== '';
  const prose: OpenCodeCarriedField['prose'] = [
    { name: [name], piece: { value: titled ? field.title : field.key, context: 'question.field.label', part: `${part}.${titled ? 'title' : 'key'}` } },
    { name: [name], piece: { value: field.description, context: 'question.field.description', part: `${part}.description` } },
    { name: [name], piece: { value: field.placeholder, context: 'question.field.placeholder', part: `${part}.placeholder` } },
    ...suggestedValues(field).map((value) => ({
      name: [name, ' (suggested answer)'], piece: { value, context: 'question.field.hint', part: `${part}.hint` },
    })),
    ...choices.flatMap(({ option, name: position }) => {
      const optionName = [name, ' ', { name: offered.get(option.value)! }];
      return [
        { name: optionName, piece: { value: option.label, context: 'question.option.label', part: `${position}.label` } },
        { name: optionName, piece: { value: option.description, context: 'question.option.description', part: `${position}.description` } },
      ];
    }),
  ];
  const required = openCodeFormFieldRequired(field);
  const necessity = required ? 'required' : field.required === true || type === 'external' ? 'conditionally required' : 'optional';
  const constraints = constraintsOf(field, type, input.fields, 0, true, input.keyOf)
    .map((sentence) => display.credentials.published(openCodeComposedText(sentence, display.credentials.settleValue).settled));
  if (values.length) {
    constraints.push(openCodeStructuralText(display, ['Options: ', ...values.flatMap((value, at) => [...(at ? [', '] : []), { name: value }]),
      field.custom === true ? ' or a custom value.' : '.']));
  }
  if (type === 'external') {
    const url = openCodeFormProse(display, changes)(field.url, SUMMARY_MAX, 'question.field.url', `${part}.url`);
    if (url !== undefined) constraints.unshift(openCodeStructuralText(display, ['URL: ', url]));
  }
  const head = openCodeStructuralText(display, [name, `: ${type}${type === 'multiselect' ? ' (array of strings)' : ''} (${necessity})`]);
  const structure = constraints.length ? openCodeStructuralText(display, [head, ' ', ...constraints.flatMap((sentence, at) => [...(at ? ['\n'] : []), sentence])]) : head;
  const decoded = (entry: string) => native.get(entry) ?? entry;
  return { required: necessity !== 'optional', structure, prose,
    decode: (value: OpenCodeFormValue) => (typeof value === 'string' ? decoded(value) : Array.isArray(value) ? value.map(decoded) : value) };
}

/**
 * One OpenCode field, every type OpenCode sends, with OpenCode's own optionality (`required` absent is optional; a field
 * that applies only under conditions is optional here and OpenCode's own check decides). Number and integer fields are
 * text OpenCode's TUI reads with `Number`; an external field is a confirmation of the action at its URL; choices past
 * the protocol's count can be given as one's own answer.
 */
export function openCodeFormField(input: FormPresentation & { readonly requestId: AgentRequestId }): OpenCodeFormField {
  const field = input.native;
  const { key } = field;
  const { type, options, set, label, description } = presentation(input);
  const fieldId = parseAgentRequestFieldId(openCodeLocalId('field', `${input.requestId}\u0000${key}`));
  const common = { fieldId, label, ...(description ? { description } : {}), required: openCodeFormFieldRequired(field),
    sensitivity: 'ordinary' as const };
  if (type === 'external') {
    return { key, field: { ...common, kind: 'confirmation', confirmLabel: input.display.compose`I finished` },
      encode: (answer) => answer.kind === 'confirmation' ? answer.confirmed : undefined };
  }
  if (type === 'boolean') return { key, field: { ...common, kind: 'boolean' }, encode: (answer) => answer.kind === 'boolean' ? answer.value : undefined };
  // JSON carries -0 as 0, which is what OpenCode receives.
  if (type === 'number' || type === 'integer') {
    return { key, field: { ...common, kind: 'text', multiline: false, maxLength: AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH },
      encode: (answer) => answer.kind === 'text' ? Number(answer.value) + 0 : undefined };
  }
  if (!set) {
    const maxLength = Math.max(1, Math.min(openCodeFormCount(field.maxLength) ?? AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH, AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH));
    return { key, field: { ...common, kind: 'text', multiline: true, maxLength },
      encode: (answer) => answer.kind !== 'text' ? undefined : type === 'multiselect' ? [answer.value] : answer.value };
  }
  const allowOther = field.custom === true || (options !== undefined && options.length > set.choices.length);
  const native = (alias: string) => set.values.get(alias)!;
  if (type === 'string') {
    return { key, field: { ...common, kind: 'single_select', options: set.choices, allowOther },
      encode: (answer) => answer.kind !== 'single_select' ? undefined : answer.other ?? (answer.value === undefined ? undefined : native(answer.value)) };
  }
  const listed = Math.min(set.choices.length + (allowOther ? 1 : 0), AGENT_ELICITATION_OPTIONS_MAX_LENGTH);
  const maxItems = openCodeFormCount(field.maxItems) ?? 0;
  return { key, field: { ...common, kind: 'multi_select', options: set.choices, allowOther, maxSelections: maxItems > 0 ? Math.min(maxItems, listed) : listed },
    encode: (answer) => answer.kind !== 'multi_select' ? undefined : [...answer.values.map(native), ...(answer.other === undefined ? [] : [answer.other])] };
}
