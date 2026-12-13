// ------------------------------------------------------------------------------------------------
//                formAnswer.ts - OpenCode's own check of a form answer, made before anything is written - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { nativeRecord } from '../events/types.js';
import type { OpenCodeNative, OpenCodeRawText } from '../raw.js';
import { OPENCODE_FORM_CONDITION_OPERATOR } from '../tolerance.js';
import { OpenCodeAnswerRefusal, type OpenCodeFormValue } from './types.js';

type Native = Readonly<Record<string, OpenCodeNative | undefined>>;
type Answer = Readonly<Record<string, OpenCodeFormValue>>;

function isFormValue(value: unknown): value is OpenCodeFormValue {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
    || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));
}

/** Reads the JSON carrier before the combined answer goes through native field validation. */
export function readOpenCodeAdditionalAnswers(value: string): readonly [string, OpenCodeFormValue][] {
  try {
    const answer: unknown = JSON.parse(value);
    if (answer && typeof answer === 'object' && !Array.isArray(answer)) {
      const entries = Object.entries(answer);
      const typed = entries.filter((entry): entry is [string, OpenCodeFormValue] => isFormValue(entry[1]));
      if (typed.length === entries.length) return typed;
    }
  } catch {
    // The value was not an OpenCode answer object.
  }
  throw new OpenCodeAnswerRefusal('additional answers must be an object of OpenCode form values');
}

/** A numeric bound as OpenCode reads it: a number, or the JSON spelling of a non-finite one (`Form.NumberField`). */
export function openCodeFormNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  return value === 'Infinity' || value === '-Infinity' || value === 'NaN' ? Number(value) : undefined;
}

/** A length or count bound (`NonNegativeInt`). */
export function openCodeFormCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The answer's value for `key`, own properties only: a key such as `constructor` names nothing inherited. */
function valueOf(answer: Answer, key: unknown): OpenCodeFormValue | undefined {
  return typeof key === 'string' && Object.hasOwn(answer, key) ? answer[key] : undefined;
}

interface OpenCodeFormCondition {
  readonly key: string;
  readonly op: 'eq' | 'neq';
  readonly value: OpenCodeRawText | number | boolean;
  readonly target: Native;
}

export function openCodeFormCondition(entry: OpenCodeNative | undefined, fields: readonly Native[]): OpenCodeFormCondition | undefined {
  const condition = nativeRecord(entry);
  if (!condition) return undefined;
  const { key, value } = condition;
  const op = OPENCODE_FORM_CONDITION_OPERATOR.read(condition.op);
  if (typeof key !== 'string' || op === undefined) return undefined;
  const target = fields.find((field) => field.key === key);
  if (!target) return undefined;
  const known = (target.type === 'string' || target.type === 'multiselect') ? typeof value === 'string'
    : (target.type === 'boolean' || target.type === 'external') ? typeof value === 'boolean'
      : (target.type === 'number' || target.type === 'integer') && openCodeFormNumber(value) !== undefined;
  if (!known || (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number')) return undefined;
  return { key, op, value, target };
}

/** A condition on an unanswered field is false. OpenCode alone can interpret an unknown condition. */
function applicability(field: Native, fields: readonly Native[], answer: Answer): 'active' | 'inactive' | 'unknown' {
  if (field.when === undefined) return 'active';
  if (!Array.isArray(field.when)) return 'unknown';
  let active = true;
  for (const entry of field.when) {
    const when = openCodeFormCondition(entry, fields);
    if (!when) return 'unknown';
    const value = valueOf(answer, when.key);
    const hit = Array.isArray(value) ? value.some((item) => item === when.value) : value === when.value;
    if (value === undefined || (when.op === 'eq' ? !hit : hit)) active = false;
  }
  return active ? 'active' : 'inactive';
}

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function textProblem(field: Native, value: string, listed: (item: unknown) => boolean, choices: boolean): string | undefined {
  const minLength = openCodeFormCount(field.minLength);
  const maxLength = openCodeFormCount(field.maxLength);
  if (field.required === true && value.length === 0) return 'is required';
  if (minLength !== undefined && value.length < minLength) return 'is too short';
  if (maxLength !== undefined && value.length > maxLength) return 'is too long';
  if (typeof field.pattern === 'string') {
    try {
      if (!new RegExp(field.pattern).test(value)) return 'does not match its pattern';
    } catch {
      // OpenCode validates patterns this runtime cannot evaluate.
    }
  }
  if (field.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value)) return 'expects an email address';
  if (field.format === 'uri') {
    try {
      new URL(value);
    } catch {
      return 'expects a URI';
    }
  }
  if (field.format === 'date' && !isDate(value)) return 'expects a date';
  if (field.format === 'date-time' && Number.isNaN(new Date(value).getTime())) return 'expects a date and time';
  if (choices && field.custom !== true && !listed(value)) return 'expects one of its choices';
  return undefined;
}

/** OpenCode's `validateField` for one answered field; a type OpenCode 2.2.5 does not know has no check here, as there. */
function valueProblem(field: Native, value: OpenCodeFormValue): string | undefined {
  const options = Array.isArray(field.options) ? field.options.map((option) => nativeRecord(option)?.value) : undefined;
  const listed = (item: unknown) => options?.some((option) => option === item) === true;
  if (field.type === 'string') return typeof value === 'string' ? textProblem(field, value, listed, options !== undefined) : 'expects text';
  if (field.type === 'number' || field.type === 'integer') {
    const minimum = openCodeFormNumber(field.minimum);
    const maximum = openCodeFormNumber(field.maximum);
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'expects a number';
    if (field.type === 'integer' && !Number.isInteger(value)) return 'expects an integer';
    if (minimum !== undefined && value < minimum) return 'is too small';
    if (maximum !== undefined && value > maximum) return 'is too large';
    return undefined;
  }
  if (field.type === 'boolean') return typeof value === 'boolean' ? undefined : 'expects yes or no';
  if (field.type !== 'multiselect') return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return 'expects selections';
  const minItems = openCodeFormCount(field.minItems);
  const maxItems = openCodeFormCount(field.maxItems);
  if (field.required === true && value.length === 0) return 'is required';
  if (minItems !== undefined && value.length < minItems) return 'has too few selections';
  if (maxItems !== undefined && value.length > maxItems) return 'has too many selections';
  if (field.custom !== true && value.some((item) => !listed(item))) return 'expects only its choices';
  return undefined;
}

/**
 * Why OpenCode 2.2.5 would refuse `answer` to a form with these fields (`validateAnswer` in `packages/core/src/form.ts`),
 * or undefined when it accepts it. Fields are named by position: the reason carries no OpenCode text.
 */
export function openCodeAnswerProblem(fields: readonly Native[], answer: Answer): string | undefined {
  for (const [index, field] of fields.entries()) {
    const applies = applicability(field, fields, answer);
    if (applies === 'unknown') continue;
    const value = valueOf(answer, field.key);
    const problem = applies === 'inactive' ? (value === undefined ? undefined : 'does not apply to the other answers')
      : field.type === 'external' ? (value === true ? undefined : 'needs its external action confirmed')
        : value === undefined ? (field.required === true ? 'is required' : undefined) : valueProblem(field, value);
    if (problem) return `field ${index + 1} ${problem}`;
  }
  return undefined;
}
