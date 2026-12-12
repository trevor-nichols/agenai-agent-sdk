// ------------------------------------------------------------------------------------------------
//                ini.ts - The `ini` decoder OpenCode 2.2.5 bundles for npm's configuration, ported exactly (item 6) - Dependencies: none
// ------------------------------------------------------------------------------------------------

import type { OpenCodeWrittenCredential } from '../credentialSources.js';
import { openCodeJsonSpelling } from './json.js';

/** A decoded section: keys made with no prototype, as `ini` makes them. */
export type OpenCodeIniSection = Record<string, unknown>;

const LINE = /^\[([^\]]*)\]\s*$|^([^=]+)(=(.*))?$/iu;
const own = (value: unknown, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const quoted = (value: string) => (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"));
const container = (value: unknown): value is OpenCodeIniSection => value !== null && typeof value === 'object';

/**
 * `ini`'s `unsafe`: a quoted value JSON-parsed (single quotes dropped first), whatever JSON it holds; otherwise cut at
 * the first `;` or `#` not escaped, `\;`, `\#` and `\\` unescaped, any other escape kept, and trimmed.
 */
export function openCodeIniUnsafe(raw: string | undefined): unknown {
  let value = (raw || '').trim();
  if (quoted(value)) {
    if (value.charAt(0) === "'") value = value.slice(1, -1);
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }
  let escaping = false;
  let unescaped = '';
  for (const character of value) {
    if (escaping) {
      unescaped += '\\;#'.includes(character) ? character : `\\${character}`;
      escaping = false;
    } else if (';#'.includes(character)) break;
    else if (character === '\\') escaping = true;
    else unescaped += character;
  }
  if (escaping) unescaped += '\\';
  return unescaped.trim();
}

/** `ini`'s section split: on `separator`, never where it follows a backslash. */
function splitSections(text: string, separator: string): string[] {
  const sections: string[] = [];
  let lastMatch = 0;
  let lastSeparator = 0;
  for (let next = text.indexOf(separator); next !== -1; next = text.indexOf(separator, lastMatch)) {
    lastMatch = next + separator.length;
    if (next > 0 && text[next - 1] === '\\') continue;
    sections.push(text.slice(lastSeparator, next));
    lastSeparator = next + separator.length;
  }
  sections.push(text.slice(lastSeparator));
  return sections;
}

/**
 * `ini.decode` with npm's options (`bracketedArray` on): lines split on any run of `\r` and `\n`, blank and `;`/`#`
 * comment lines skipped; `[name]` opens a section; `key = value`, or a bare `key` (true); `key[]` collects an array;
 * `true`, `false` and `null` become their literals; `__proto__` is never set. A section whose name has dots then nests.
 * A section named like an existing plain value takes no keys, as the sloppy-mode original silently drops them.
 */
export function openCodeIniDecode(text: string, onValue?: (name: string, value: unknown, raw: string) => void): OpenCodeIniSection {
  const root: OpenCodeIniSection = Object.create(null) as OpenCodeIniSection;
  let section: unknown = root;
  for (const line of text.split(/[\r\n]+/gu)) {
    if (!line || /^\s*[;#]/u.test(line) || /^\s*$/u.test(line)) continue;
    const match = LINE.exec(line);
    if (!match) continue;
    if (match[1] !== undefined) {
      const name = openCodeIniUnsafe(match[1]) as string;
      if (name === '__proto__') {
        section = Object.create(null);
        continue;
      }
      section = root[name] = root[name] || Object.create(null);
      continue;
    }
    const key = openCodeIniUnsafe(match[2]);
    const isArray = typeof key === 'string' && key.length > 2 && key.slice(-2) === '[]';
    const name = String(isArray ? (key as string).slice(0, -2) : key);
    if (name === '__proto__') continue;
    const raw = match[3] ? openCodeIniUnsafe(match[4]) : true;
    const value = raw === 'true' || raw === 'false' || raw === 'null' ? JSON.parse(raw) as unknown : raw;
    if (!container(section)) continue;
    if (match[4]) onValue?.(name, value, match[4]);
    if (isArray) {
      if (!own(section, name)) section[name] = [];
      else if (!Array.isArray(section[name])) section[name] = [section[name]];
    }
    if (Array.isArray(section[name])) (section[name] as unknown[]).push(value);
    else section[name] = value;
  }
  const nested: string[] = [];
  for (const name of Object.keys(root)) {
    if (!own(root, name) || typeof root[name] !== 'object' || Array.isArray(root[name])) continue;
    const parts = splitSections(name, '.');
    let target: OpenCodeIniSection = root;
    const last = parts.pop()!;
    const unescaped = last.replace(/\\\./gu, '.');
    for (const part of parts) {
      if (part === '__proto__') continue;
      if (!own(target, part) || typeof target[part] !== 'object') target[part] = Object.create(null);
      target = target[part] as OpenCodeIniSection;
    }
    if (target === root && unescaped === last) continue;
    target[unescaped] = root[name];
    nested.push(name);
  }
  for (const name of nested) delete root[name];
  return root;
}

/** Written bytes corresponding to an admitted value, as ini's quoted and unquoted forms decode them. */
export function openCodeIniSpelling(raw: string, value: string): OpenCodeWrittenCredential<'json' | 'ini'> | undefined {
  const text = raw.trim();
  if (text === value) return undefined;
  if (quoted(text)) {
    const json = text.startsWith("'") ? text.slice(1, -1) : text;
    return json.startsWith('"') && json.endsWith('"') ? openCodeJsonSpelling(json.slice(1, -1), value) : undefined;
  }
  let decoded = '';
  const offsets = [0];
  for (const unit of text.matchAll(/\\[\\;#]|[;#]|[^]/g)) {
    const spelling = unit[0];
    if (spelling === ';' || spelling === '#') break;
    decoded += spelling.length === 2 ? spelling[1] : spelling;
    offsets.push(unit.index + spelling.length);
  }
  return decoded.trimEnd() === value && value !== text.slice(0, offsets[value.length])
    ? { text: text.slice(0, offsets[value.length]), offsets: offsets.slice(0, value.length + 1), encoding: 'ini' } : undefined;
}
