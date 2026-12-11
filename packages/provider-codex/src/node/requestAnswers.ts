// ------------------------------------------------------------------------------------------------
//                requestAnswers.ts - The answer bounds a Codex request declares, checked before any reply is written
// ------------------------------------------------------------------------------------------------

import type { CodexJsonObject } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Rejected Answers
// ------------------------------------------------------------------------------------------------

/** An answer the request's own constraints forbid; nothing has been written, so the request stays open. */
export class CodexAnswerRejectedError extends Error {
  override readonly name = 'CodexAnswerRejectedError';
}

// ------------------------------------------------------------------------------------------------
//                MCP Form Bounds
// ------------------------------------------------------------------------------------------------

type CodexMcpStringFormat = 'email' | 'uri' | 'date' | 'date-time';

/** The bounds one MCP form property declares in Codex's elicitation schema; formats Codex does not define are not checked. */
export type CodexMcpFieldBounds = Readonly<{
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  format?: CodexMcpStringFormat;
}>;

const COUNT_BOUNDS = ['minItems', 'maxItems', 'minLength', 'maxLength'] as const;
const VALUE_BOUNDS = ['minimum', 'maximum'] as const;
const FORMATS: ReadonlySet<string> = new Set<CodexMcpStringFormat>(['email', 'uri', 'date', 'date-time']);

function isFormat(value: unknown): value is CodexMcpStringFormat {
  return typeof value === 'string' && FORMATS.has(value);
}

export function codexMcpFieldBounds(schema: CodexJsonObject): CodexMcpFieldBounds | undefined {
  const bounds: { -readonly [Key in keyof CodexMcpFieldBounds]: CodexMcpFieldBounds[Key] } = {};
  for (const key of COUNT_BOUNDS) {
    const value = schema[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) bounds[key] = value;
  }
  for (const key of VALUE_BOUNDS) {
    const value = schema[key];
    if (typeof value === 'number' && Number.isFinite(value)) bounds[key] = value;
  }
  if (isFormat(schema.format)) bounds.format = schema.format;
  return Object.keys(bounds).length === 0 ? undefined : bounds;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/u;

function calendarDate(year: string, month: string, day: string): boolean {
  const y = Number(year);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][Number(month) - 1];
  return days !== undefined && Number(day) >= 1 && Number(day) <= days;
}

/** RFC 3339 dates and times, RFC 3986 absolute URIs, and an address with a domain; lenient so no valid value is refused. */
const FORMAT_CHECKS: Readonly<Record<CodexMcpStringFormat, (value: string) => boolean>> = {
  email: (value) => /^.+@[^\s@]+$/u.test(value),
  uri: (value) => /^[A-Za-z][A-Za-z\d+.-]*:\S*$/u.test(value),
  date: (value) => {
    const match = DATE.exec(value);
    return match !== null && calendarDate(match[1]!, match[2]!, match[3]!);
  },
  'date-time': (value) => {
    const match = DATE_TIME.exec(value);
    return match !== null && calendarDate(match[1]!, match[2]!, match[3]!)
      && Number(match[4]) <= 23 && Number(match[5]) <= 59 && Number(match[6]) <= 60
      && (match[7] === undefined || (Number(match[7]) <= 23 && Number(match[8]) <= 59));
  },
};

function within(count: number, minimum: number | undefined, maximum: number | undefined, message: string): void {
  if ((minimum !== undefined && count < minimum) || (maximum !== undefined && count > maximum)) {
    throw new CodexAnswerRejectedError(message);
  }
}

function range(minimum: number | undefined, maximum: number | undefined): string {
  if (minimum !== undefined && minimum === maximum) return `exactly ${minimum}`;
  if (minimum !== undefined && maximum !== undefined) return `between ${minimum} and ${maximum}`;
  return minimum !== undefined ? `at least ${minimum}` : `at most ${maximum}`;
}

/**
 * Refuses a value outside its property's bounds. String length counts UTF-16 code units, as the Agent
 * Protocol counts the `maxLength` the request publishes, so the bound checked is the bound shown.
 */
export function assertCodexMcpAnswerBounds(bounds: CodexMcpFieldBounds | undefined, value: unknown): void {
  if (bounds === undefined) return;
  if (Array.isArray(value)) {
    within(value.length, bounds.minItems, bounds.maxItems,
      `The MCP server accepts ${range(bounds.minItems, bounds.maxItems)} selections for this field.`);
  } else if (typeof value === 'number') {
    within(value, bounds.minimum, bounds.maximum,
      `The MCP server accepts a number ${range(bounds.minimum, bounds.maximum)} for this field.`);
  } else if (typeof value === 'string') {
    within(value.length, bounds.minLength, bounds.maxLength,
      `The MCP server accepts ${range(bounds.minLength, bounds.maxLength)} characters for this field.`);
    if (bounds.format !== undefined && !FORMAT_CHECKS[bounds.format](value)) {
      throw new CodexAnswerRejectedError(`The MCP server accepts only a valid ${bounds.format} for this field.`);
    }
  }
}
