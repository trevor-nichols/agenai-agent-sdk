// ------------------------------------------------------------------------------------------------
//                mcpUrlTwin.ts - Make syntactically comparable MCP URL inputs
// ------------------------------------------------------------------------------------------------

import { advanced, cursorHostSeparators, type UrlField, type UrlLayout } from './mcpUrlLayout.js';
import { cursorNumericChoices } from './mcpUrlNumbers.js';

const twinVariants = 4;
const symbolTwins = 'qzwk';
// Characters that shape a field (delimiters, dot segments, escape introducers) stay as they are.
const structural: Readonly<Record<UrlField, string>> = {
  scheme: '', userinfo: '%', host: '.．。｡[]:%', port: '', path: '/\\.%', query: '%', fragment: '%',
};

function asciiTwin(character: string, variant: number) {
  const lower = character.toLowerCase();
  const code = lower.charCodeAt(0);
  // Hex letters stay hex letters, so an escape keeps its validity.
  const twin = code <= 102 ? ['badcfe', 'bcdefa', 'defabc', 'fabcde'][variant]![code - 97]!
    : String.fromCharCode(103 + (code - 103 + [10, 1, 7, 13][variant]!) % 20);
  return character === lower ? twin : twin.toUpperCase();
}

function differentCharacter(character: string, variant: number): string {
  if (/^[a-z]$/iu.test(character) && character.charCodeAt(0) < 128) return asciiTwin(character, variant);
  if (/^[0-9]$/u.test(character)) return String((Number(character) + [1, 9, 5, 3][variant]!) % 10);
  if (/^[Ａ-Ｚａ-ｚ０-９]$/u.test(character)) {
    return String.fromCharCode(differentCharacter(character.normalize('NFKC'), variant).charCodeAt(0) + 0xfee0);
  }
  const category = [/^\p{Ll}$/u, /^\p{Lu}$/u, /^\p{Lt}$/u, /^\p{Lm}$/u, /^\p{Lo}$/u, /^\p{Nd}$/u]
    .find((pattern) => pattern.test(character));
  if (category) {
    const point = character.codePointAt(0)!;
    const offsets = [1, -1, 2, -2, 3, -3, 4, -4];
    for (const offset of [...offsets.slice(variant * 2), ...offsets.slice(0, variant * 2)]) {
      const replacement = String.fromCodePoint(point + offset);
      if (category.test(replacement) && Buffer.byteLength(replacement) === Buffer.byteLength(character)
        && replacement.normalize('NFKC').toLowerCase() !== character.normalize('NFKC').toLowerCase()) return replacement;
    }
  }
  return character;
}

// Outside the host the parser never decodes an escape; only %2E marks a dot segment.
function escapeDigit(byte: number, digit: 1 | 2, original: string, variant: number) {
  if (byte === 0x2e) return digit === 2 ? (original === 'e' ? 'E' : 'e') : original;
  for (let step = 1; step < 16; step++) {
    const nibble = (parseInt(original, 16) + step * [1, 15, 3, 5][variant]!) % 16;
    const next = digit === 1 ? nibble * 16 + (byte & 15) : (byte & 0xf0) + nibble;
    if (next !== 0x2e) return original === original.toUpperCase() ? nibble.toString(16).toUpperCase() : nibble.toString(16);
  }
  return original;
}

function hostEscapes(run: string, variant: number) {
  let decoded: string;
  try { decoded = decodeURIComponent(run); } catch { return run; }
  let offset = 0;
  let twin = '';
  for (const character of decoded) {
    const width = Buffer.byteLength(character) * 3;
    const replacement = /^[\p{L}\p{Nd}]$/u.test(character) ? differentCharacter(character, variant) : character;
    twin += replacement === character ? run.slice(offset, offset + width)
      : [...Buffer.from(replacement)].map((byte) => '%' + byte.toString(16).padStart(2, '0').toUpperCase()).join('');
    offset += width;
  }
  return twin;
}

export function cursorMcpUrlTwins(raw: string, offset: number, value: string, url: URL, layout: UrlLayout) {
  const end = offset + value.length;
  const owned = (index: number) => index >= offset && index < end;
  const schemeEnd = layout.fields.scheme?.to ?? 0;
  const escapeAt = new Map(layout.escapes.map((triplet) => [triplet[0], triplet]));
  const escapeDigits = new Map(layout.escapes.flatMap((triplet) => [[triplet[1], triplet], [triplet[2], triplet]] as const));
  const punycode = new Set<number>();
  for (const label of layout.labels) {
    const text = raw.slice(label.from, label.to);
    if (/^xn--/iu.test(text)) for (let index = label.from; index < label.from + 4; index++) punycode.add(index);
  }
  const userinfo = layout.fields.userinfo;
  const separator = userinfo ? raw.indexOf(':', userinfo.from) : -1;
  const twins: string[] = [];
  for (let variant = 0; variant < twinVariants; variant++) {
    const numeric = cursorNumericChoices(layout, url, owned, variant);
    if (!numeric) continue;
    let twin = '';
    for (let index = offset; index < end;) {
      const field = layout.fieldOf(index);
      const triplet = escapeAt.get(index);
      if (field === 'host' && triplet && owned(triplet[2])) {
        // Host escapes decode, so a run inside the value varies by its decoded letters.
        let stop = index;
        while (escapeAt.has(stop) && owned(escapeAt.get(stop)![2])) stop = advanced(stop, escapeAt.get(stop)![2] + 1);
        twin += hostEscapes(raw.slice(index, stop), variant);
        index = advanced(index, stop);
        continue;
      }
      const character = String.fromCodePoint(raw.codePointAt(index)!);
      const at = index;
      index = advanced(at, at + character.length);
      const digitOf = escapeDigits.get(at);
      if (at < schemeEnd || punycode.has(at) || !layout.kept(at) || !field) twin += character;
      else if (numeric.fixed.has(at)) twin += numeric.choices.get(at) ?? character;
      else if (digitOf) {
        const byte = parseInt(raw[digitOf[1]]! + raw[digitOf[2]]!, 16);
        twin += field === 'host' ? character : escapeDigit(byte, digitOf[1] === at ? 1 : 2, character, variant);
      } else if (/^[\p{L}\p{N}]$/u.test(character)) {
        // A host label written with such text is masked whole, so it may stay.
        const changed = differentCharacter(character, variant);
        twin += changed !== character || field === 'host' ? changed : symbolTwins[variant];
      } else if (structural[field].includes(character) || cursorHostSeparators.has(character)
        || (field === 'userinfo' && at === separator) || ((field === 'query' || field === 'fragment') && at === layout.fields[field]!.from)
        || (field === 'host' && character.codePointAt(0)! > 0x7f)) {
        twin += character;
      } else twin += symbolTwins[variant];
    }
    const candidate = raw.slice(0, offset) + twin + raw.slice(end);
    if (candidate !== raw && !twins.includes(candidate)) twins.push(candidate);
  }
  return twins;
}

// For an escape the value only partly supplies, a probe varies the template's
// side of it, so each derived URL shows where that escape lands.
export function cursorMcpUrlEscapeProbes(raw: string, offset: number, end: number, layout: UrlLayout) {
  const probes: string[] = [];
  for (const triplet of layout.escapes) {
    const inside = triplet.filter((index) => index >= offset && index < end).length;
    if (inside === 0 || inside === 3 || layout.fieldOf(triplet[0]) === 'host') continue;
    const byte = parseInt(raw[triplet[1]]! + raw[triplet[2]]!, 16);
    const digit = triplet.slice(1).findIndex((index) => (index < offset || index >= end) && (byte !== 0x2e || index === triplet[2]));
    if (digit < 0) continue;
    const at = triplet[digit + 1]!;
    probes.push(raw.slice(0, at) + escapeDigit(byte, digit === 0 ? 1 : 2, raw[at]!, 0) + raw.slice(at + 1));
  }
  return probes;
}
