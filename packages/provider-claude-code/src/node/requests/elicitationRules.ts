// ------------------------------------------------------------------------------------------------
//                elicitationRules.ts - Claude Code's own checks and messages for MCP form values
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';

import { nativeCount, nativeString, type NativeRecord } from '../sdk/contracts.js';
import { createClaudeCodeRequestDisplay } from './contracts.js';
import { claudeCodeMcpChoices } from './elicitationChoices.js';

/** Claude's own format checks and messages, without its model-backed natural-language dates. */
const FORMATS: Readonly<Record<string, readonly [z.ZodType, string]>> = Object.freeze({
  email: [z.email(), 'Must be a valid email address, e.g. user@example.com'],
  uri: [z.url(), 'Must be a valid URI, e.g. https://example.com'],
  date: [z.iso.date(), 'Must be a valid date, e.g. 2024-03-15'],
  'date-time': [z.iso.datetime({ offset: true }), 'Must be a valid date-time, e.g. 2024-03-15T14:30:00Z'],
});

export const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
export const finite = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

export const format = (schema: NativeRecord) => {
  const name = nativeString(schema.format);
  return name !== undefined && Object.hasOwn(FORMATS, name) ? FORMATS[name] : undefined;
};

export function numberRule(schema: NativeRecord, integer: boolean): string {
  const noun = integer ? 'an integer' : 'a number';
  const shown = (value: number) => (Number.isInteger(value) && !integer ? `${value}.0` : String(value));
  const minimum = finite(schema.minimum);
  const maximum = finite(schema.maximum);
  if (minimum !== undefined && maximum !== undefined) return `Must be ${noun} between ${shown(minimum)} and ${shown(maximum)}`;
  if (minimum !== undefined) return `Must be ${noun} >= ${shown(minimum)}`;
  return maximum !== undefined ? `Must be ${noun} <= ${shown(maximum)}` : `Must be ${noun}`;
}

/** Choices are checked by Claude's values only, so no native text is shown. */
const VALUES_ONLY = createClaudeCodeRequestDisplay(false);

/** A JSON value for a property past the protocol's field limit, read as Claude's form reads it: the rule it breaks, if any. */
export function claudeCodeMcpValueViolation(schema: NativeRecord, value: unknown): string | undefined {
  const { multi, choices } = claudeCodeMcpChoices(schema, 'value', VALUES_ONLY);
  const natives = choices.map((choice) => choice.native);
  if (choices.length > 0 && multi) {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !natives.includes(entry))) return "Must be one of Claude Code's choices";
    const minimum = nativeCount(schema.minItems);
    const maximum = nativeCount(schema.maxItems);
    if (minimum && value.length < minimum) return `Select at least ${plural(minimum, 'item')}`;
    return maximum !== undefined && value.length > maximum ? `Select at most ${plural(maximum, 'item')}` : undefined;
  }
  if (choices.length > 0) return typeof value === 'string' && natives.includes(value) ? undefined : "Must be one of Claude Code's choices";
  if (schema.type === 'boolean') return typeof value === 'boolean' ? undefined : 'Must be true or false';
  if (schema.type === 'number' || schema.type === 'integer') {
    const integer = schema.type === 'integer';
    const [minimum, maximum] = [finite(schema.minimum), finite(schema.maximum)];
    const valid = typeof value === 'number' && Number.isFinite(value) && (!integer || Number.isInteger(value))
      && (minimum === undefined || value >= minimum) && (maximum === undefined || value <= maximum);
    return valid ? undefined : numberRule(schema, integer);
  }
  if (typeof value !== 'string') return 'Must be text';
  const [minimum, maximum] = [nativeCount(schema.minLength), nativeCount(schema.maxLength)];
  if (minimum !== undefined && value.length < minimum) return `Must be at least ${plural(minimum, 'character')}`;
  if (maximum !== undefined && value.length > maximum) return `Must be at most ${plural(maximum, 'character')}`;
  const check = format(schema);
  return check && value !== '' && !check[0].safeParse(value).success ? check[1] : undefined;
}
