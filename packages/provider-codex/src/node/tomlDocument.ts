import { parse, TomlDate, type TomlTable, type TomlValue } from 'smol-toml';

import { checkCodexTomlScalar, NON_TOML_WHITESPACE } from './tomlScalars.js';
import { TomlScanner, type CodexTomlString } from './tomlStrings.js';

export type CodexTomlValue = TomlValue;
export type CodexTomlTable = TomlTable;

export interface CodexTomlDocument {
  readonly root: CodexTomlTable;
  stringAt(owner: object, name: string): CodexTomlString | undefined;
}

const options = { integersAsBigInt: 'asNeeded' } as const;

/** Strings and comments, which hold no scalar, as a lexer meets them; anything else may be a scalar. */
const STRING_OR_COMMENT = String.raw`"""(?:[^"\\]|\\[\s\S]|"(?!""))*"""{0,2}|'''[\s\S]*?'''{0,2}|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|#[^\n]*`;
/**
 * TOML 1.1, Offset Date-Time and Local Time (RFC 3339 section 5.6): `time-second` runs to 60 for a leap second.
 * smol-toml decodes through JavaScript's `Date`, which refuses 60, so it decodes a copy holding 59 there.
 */
const LEAP_SECOND = new RegExp(String.raw`${STRING_OR_COMMENT}|(?<=\d{2}:\d{2}:)60(?!\d)`, 'gu');

/** Decode with smol-toml, then enforce the exec-server's TOML 1.1 document boundary. */
export function parseCodexToml(source: string): CodexTomlDocument {
  // toml_parser's lexer skips one leading byte-order mark, which `read_to_string` keeps.
  const text = source.startsWith('\ufeff') ? source.slice(1) : source;
  const decodable = text.replace(LEAP_SECOND, (token) => token === '60' ? '59' : token);
  const accepted = parse(decodable, options);
  const root = text.includes('\r\n') ? parse(decodable.replace(/\r\n/gu, '\n'), options) : accepted;
  const strings = indexSpellings(text, root);
  return { root, stringAt: (owner, name) => strings.get(owner)?.get(name) };
}

function indexSpellings(text: string, root: CodexTomlTable): WeakMap<object, Map<string, CodexTomlString>> {
  const reader = new TomlScanner(text);
  const checkWhitespace = NON_TOML_WHITESPACE.test(text);
  const strings = new WeakMap<object, Map<string, CodexTomlString>>();
  const active = new WeakMap<object, number>();

  const tableAt = (owner: CodexTomlTable, name: string): CodexTomlTable => {
    const value = Object.hasOwn(owner, name) ? owner[name] : undefined;
    const row = Array.isArray(value) ? value[(active.get(value) ?? 0) - 1] : value;
    return isCodexTomlTable(row) ? row : reader.fail();
  };

  const readValue = (owner: CodexTomlTable | CodexTomlValue[], name: string, decoded: CodexTomlValue | undefined): void => {
    const spelling = reader.string();
    if (spelling !== undefined) {
      if (spelling.text === decoded) {
        const fields = strings.get(owner) ?? new Map<string, CodexTomlString>();
        fields.set(name, spelling);
        strings.set(owner, fields);
      }
    } else if (reader.take('[')) {
      if (!Array.isArray(decoded)) return reader.fail();
      sequence(']', (at) => readValue(decoded, String(at), decoded[at]));
    } else if (reader.take('{')) {
      if (!isCodexTomlTable(decoded)) return reader.fail();
      sequence('}', () => assign(decoded));
    } else {
      checkCodexTomlScalar(reader, decoded, checkWhitespace);
      reader.skipScalar();
    }
  };

  const sequence = (end: ']' | '}', read: (index: number) => void): void => {
    reader.blank();
    for (let index = 0; !reader.take(end); index++) {
      read(index);
      reader.blank();
      if (reader.take(end)) return;
      reader.need(',');
      reader.blank();
    }
  };

  const assign = (table: CodexTomlTable): void => {
    const parts = reader.key();
    const owner = parts.slice(0, -1).reduce(tableAt, table);
    const name = parts.at(-1)!;
    reader.need('=');
    reader.spaces();
    readValue(owner, name, Object.hasOwn(owner, name) ? owner[name] : undefined);
  };

  let current = root;
  // The scanner enforces TOML 1.1 Comment and String rules, including escapes in quoted keys.
  // An invalid comment or scalar invalidates the document even after all credential fields.
  for (;;) {
    reader.blank();
    if (reader.peek() === undefined) break;
    if (reader.take('[')) {
      const isArray = reader.take('[');
      const parts = reader.key();
      reader.need(isArray ? ']]' : ']');
      const owner = parts.slice(0, -1).reduce(tableAt, root);
      const name = parts.at(-1)!;
      if (isArray) {
        const rows = owner[name];
        if (!Array.isArray(rows)) return reader.fail();
        active.set(rows, (active.get(rows) ?? 0) + 1);
      }
      current = tableAt(owner, name);
    } else {
      assign(current);
    }
    reader.spaces();
    reader.comment();
    if (reader.peek() !== undefined && !reader.newline()) reader.fail();
  }
  return strings;
}

export function isCodexTomlTable(value: CodexTomlValue | undefined): value is CodexTomlTable {
  return typeof value === 'object' && !Array.isArray(value) && !(value instanceof TomlDate);
}
