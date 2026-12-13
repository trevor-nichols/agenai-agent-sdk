// ------------------------------------------------------------------------------------------------
//                mcpUrlNumbers.ts - Range-keeping replacement digits for numeric URL fields
// ------------------------------------------------------------------------------------------------

import { isIPv4 } from 'node:net';
import type { RawCharacter, UrlLayout } from './mcpUrlLayout.js';

type Digit = RawCharacter & { readonly owned: boolean; readonly normalized: string };
type NumberRules = { readonly limit: number; readonly excluded?: number; readonly significant?: boolean; readonly zero?: boolean };

export const cursorDefaultPorts: Readonly<Record<string, number>> = { http: 80, https: 443, ws: 80, wss: 443, ftp: 21 };
const nonzeroHex = '123456789abcdef';
const separators = new Set(['.', '．', '。', '｡']);
// Each step is coprime with its base, so a variant visits every other digit once.
const digitSteps: Readonly<Record<number, readonly number[]>> = { 8: [7, 1, 3, 5], 10: [9, 1, 3, 7], 16: [15, 1, 3, 5] };

// A fullwidth digit is a digit to the host parser; the twin keeps its width.
function written(original: string, chosen: string) {
  const code = original.codePointAt(0)!;
  if (code >= 0xff00) return String.fromCodePoint(chosen.toUpperCase().charCodeAt(0) + 0xfee0);
  return original === original.toUpperCase() ? chosen.toUpperCase() : chosen;
}

// Chooses replacement digits for the value's positions so the number keeps its
// field's range, radix, printed length and any value the parser treats specially.
function fitNumber(digits: readonly Digit[], base: number, rules: NumberRules, variant: number, choices: Map<number, string>) {
  const step = digitSteps[base]![variant]!;
  const leading = rules.significant ? digits.findIndex(({ normalized }) => normalized !== '0') : -1;
  const options = digits.map(({ normalized, owned }, position) => {
    const original = parseInt(normalized, base);
    if (position < leading) return [original];
    const others = owned ? Array.from({ length: base - 1 }, (_, k) => (original + (k + 1) * step) % base) : [];
    return [...others, original].filter((value) => !(position === Math.max(leading, 0) && digits.length > 1 && rules.significant && value === 0));
  });
  const least = options.map((values) => Math.min(...values));
  const rest = least.map((_, position) => least.slice(position + 1).reduce((total, value) => total * base + value, 0));
  const picked: number[] = [];
  let budget = 50_000;
  function search(position: number, total: number): boolean {
    if (--budget < 0) return false;
    if (position === digits.length) {
      return total <= rules.limit && total !== rules.excluded && (rules.zero === undefined || (total === 0) === rules.zero);
    }
    for (const value of options[position]!) {
      const next = total * base + value;
      if (next * base ** (digits.length - position - 1) + rest[position]! > rules.limit) continue;
      picked[position] = value;
      if (search(position + 1, next)) return true;
    }
    return false;
  }
  if (!digits.length) return true;
  if (!search(0, 0)) return false;
  for (const [position, { index, char, owned }] of digits.entries()) {
    if (owned) choices.set(index, written(char, picked[position]!.toString(base)));
  }
  return true;
}

function split(characters: readonly Digit[]) {
  const parts: Digit[][] = [[]];
  for (const character of characters) {
    if (separators.has(character.char)) parts.push([]);
    else parts.at(-1)!.push(character);
  }
  return parts;
}

function ipv4Choices(host: readonly Digit[], variant: number, choices: Map<number, string>) {
  const parts = split(host);
  if (parts.length > 1 && parts.at(-1)!.length === 0) parts.pop();
  return parts.length <= 4 && parts.every((part, index) => {
    if (!part.length) return false;
    const limit = index < parts.length - 1 ? 255 : 256 ** (5 - parts.length) - 1;
    const text = part.map(({ normalized }) => normalized).join('');
    if (/^0x/u.test(text)) return fitNumber(part.slice(2), 16, { limit }, variant, choices);
    if (part.length > 1 && text[0] === '0') return fitNumber(part.slice(1), 8, { limit }, variant, choices);
    return fitNumber(part, 10, { limit, significant: true }, variant, choices);
  });
}

function ipv6Choices(host: readonly Digit[], variant: number, choices: Map<number, string>) {
  const lastColon = host.findLastIndex(({ char }) => char === ':');
  const tail = host.slice(lastColon + 1, -1);
  const dotted = tail.some(({ char }) => char === '.');
  for (const { index, char, owned } of dotted ? host.slice(0, lastColon + 1) : host) {
    if (!owned || !/^[1-9a-f]$/iu.test(char)) continue;
    // Zero and nonzero pieces keep their kind, so compression is unchanged.
    const twin = nonzeroHex[(nonzeroHex.indexOf(char.toLowerCase()) + [1, 7, 4, 11][variant]!) % 15]!;
    choices.set(index, char === char.toUpperCase() ? twin.toUpperCase() : twin);
  }
  return !dotted || split(tail).every((octet) => fitNumber(octet, 10,
    { limit: 255, significant: true, zero: octet.every(({ normalized }) => normalized === '0') }, variant, choices));
}

// Replacement digits for the port and an IP host, or undefined when this
// variant cannot keep every field in range.
export function cursorNumericChoices(layout: UrlLayout, url: URL, owned: (index: number) => boolean, variant: number) {
  const choices = new Map<number, string>();
  const fixed = new Set<number>();
  if (!layout.special || layout.scheme === 'file') return { choices, fixed };
  const digits = (characters: readonly RawCharacter[]) => characters.map((character) => ({
    ...character, owned: owned(character.index), normalized: character.char.normalize('NFKC').toLowerCase(),
  }));
  const port = layout.characters(layout.fields.port);
  if (port.length && port.every(({ char }) => /^\d$/u.test(char))) {
    for (const { index } of port) fixed.add(index);
    // A default port is normalised away, so the twin keeps exactly that value.
    const rules = { limit: 65_535, excluded: cursorDefaultPorts[layout.scheme], significant: true };
    if (url.port && !fitNumber(digits(port), 10, rules, variant, choices)) return;
  }
  const host = digits(layout.characters(layout.fields.host));
  const text = host.map(({ normalized }) => separators.has(normalized) ? '.' : normalized).join('');
  const ipv4 = isIPv4(url.hostname) && /^[\da-fx.]+$/u.test(text);
  const ipv6 = url.hostname.startsWith('[') && /^\[[\da-f:.]+\]$/u.test(text);
  if (ipv4 || ipv6) {
    for (const { index } of host) fixed.add(index);
    if (!(ipv4 ? ipv4Choices : ipv6Choices)(host, variant, choices)) return;
  }
  return { choices, fixed };
}
