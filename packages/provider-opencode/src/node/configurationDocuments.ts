// ------------------------------------------------------------------------------------------------
//                configurationDocuments.ts - OpenCode's configuration as reported and as written, and its references - Dependencies: none
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEvaluation } from './configurationEvaluation.js';

export type OpenCodeConfigurationJson = Readonly<Record<string, unknown>>;
type Json = OpenCodeConfigurationJson;

const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;

/** OpenCode's configuration substitutions, `{env:NAME}` and `{file:path}`, made in the text before it is parsed; a name has a character at least. */
export const OPENCODE_REFERENCE = /\{(env|file):([^}]+)\}/gu;
/** How deep the provider walks a configuration document; what lies deeper is untraced. */
export const OPENCODE_CONFIGURATION_DEPTH = 16;

/** One configuration document, with OpenCode's report and the authored string templates, when known. */
export interface OpenCodeConfigurationDocument {
  readonly reported?: Json;
  /** For a local evaluation, the templates occupy their accepted paths after substitution. */
  readonly written?: Json;
  /** The file it was written in, which its `{file:…}` references are relative to. */
  readonly path?: string;
  /** Where local inputs are known, the substitutions traced from the accepted document and how many could not be traced. */
  readonly evaluated?: Omit<OpenCodeEvaluation, 'unread'>;
  /** Files the provider could not read (a FIFO, too large, past the read's deadline): the document's own, and those it names. */
  readonly unread?: number;
}

const WHITESPACE = new Set([' ', '\t', '\n', '\r']);
// jsonc-parser ends line comments at LF or CR, including the CR of a CRLF pair.
const isLineBreak = (character: number): boolean => character === 10 || character === 13;

/** JSONC as plain JSON: comments removed, and a trailing comma before `}` or `]`, outside strings. */
function plainJson(text: string): string {
  let plain = '';
  let comma = -1;
  let previous = '';
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (character === '"') {
      const end = /"(?:[^"\\]|\\.)*"/uy;
      end.lastIndex = index;
      const literal = end.exec(text)?.[0] ?? text.slice(index);
      plain += literal;
      index += literal.length - 1;
      comma = -1;
      previous = '"';
    } else if (character === '/' && text[index + 1] === '/') {
      index += 1;
      while (index + 1 < text.length && !isLineBreak(text.charCodeAt(index + 1))) index += 1;
      plain += ' ';
    } else if (character === '/' && text[index + 1] === '*') {
      const close = text.indexOf('*/', index + 2);
      if (close < 0) throw new SyntaxError('Unterminated JSONC block comment');
      index = close + 1;
      plain += ' ';
    } else {
      if ((character === '}' || character === ']') && comma >= 0) plain = plain.slice(0, comma) + plain.slice(comma + 1);
      if (character === ',') comma = previous === '[' || previous === '{' || previous === ',' ? -1 : plain.length;
      else if (!WHITESPACE.has(character)) comma = -1;
      if (!WHITESPACE.has(character)) previous = character;
      plain += character;
    }
  }
  return plain;
}

/** Whether OpenCode's JSONC parser (`allowTrailingComma`) reads `text` without an error. */
export function openCodeJsoncValid(text: string): boolean {
  try {
    JSON.parse(plainJson(text));
    return true;
  } catch {
    return false;
  }
}

/** OpenCode's configuration text: JSON with comments and trailing commas (JSONC). */
export function parseOpenCodeConfigurationText(text: string): Json | undefined {
  try {
    return record(JSON.parse(plainJson(text)));
  } catch {
    return undefined;
  }
}

/**
 * The documents of `GET /api/config` (`[{ type: 'document', path?, info }]`), as reported: each from the file at `path`,
 * or, with none, from the inline configuration (`OPENCODE_CONFIG_CONTENT`).
 */
export function openCodeReportedDocuments(configuration: unknown): readonly Readonly<{ reported: Json; path?: string }>[] {
  if (!Array.isArray(configuration)) {
    const reported = record(configuration);
    return reported ? [{ reported }] : [];
  }
  return configuration.flatMap((value) => {
    const entry = record(value);
    const reported = record(entry?.info);
    if (!entry || !reported) return [];
    return [{ reported, ...(typeof entry.path === 'string' ? { path: entry.path } : {}) }];
  });
}
