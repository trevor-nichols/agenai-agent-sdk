import { TomlDate, type TomlValue } from 'smol-toml';

import type { TomlScanner } from './tomlStrings.js';

// TOML 1.1, Spec and Integer. Codex exec-server uses toml 0.9.11+spec-1.1.0.
export const NON_TOML_WHITESPACE = /[^\S \t\r\n]/u;
const MIN_INTEGER = -(2n ** 63n);
const MAX_INTEGER = 2n ** 63n - 1n;
const SCALAR_END = /[,#\]}\r\n]/u;

// TOML 1.1 date and time sections use RFC 3339 fields, with optional seconds.
const CLOCK = /\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?/u;
const DATE_OR_TIME = new RegExp(String.raw`^(?:(\d{4})-(\d{2})-(\d{2})(?:[Tt ]${CLOCK.source}(?:[Zz]|[+-]\d{2}:\d{2})?)?|${CLOCK.source})$`, 'u');
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function validDateOrTime(source: string): boolean {
  const match = DATE_OR_TIME.exec(source);
  if (match === null) return false;
  if (match[1] === undefined) return true;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const days = MONTH_DAYS[month - 1];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return days !== undefined && day >= 1 && day <= days + Number(month === 2 && leap);
}

export function checkCodexTomlScalar(reader: TomlScanner, value: TomlValue | undefined, checkWhitespace: boolean): void {
  if (typeof value === 'bigint' && (value < MIN_INTEGER || value > MAX_INTEGER)) reader.fail();
  const isDate = value instanceof TomlDate;
  if (!isDate && !checkWhitespace) return;

  // smol-toml trims Unicode whitespace and Date can normalize an invalid day.
  let source = '';
  for (let offset = 0, unit = reader.peek(); unit !== undefined && !SCALAR_END.test(unit); unit = reader.peek(++offset)) {
    source += unit;
  }
  const token = source.replace(/[ \t]+$/u, '');
  if (NON_TOML_WHITESPACE.test(token) || (isDate && !validDateOrTime(token))) reader.fail();
}
