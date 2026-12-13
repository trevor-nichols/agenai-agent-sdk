// ------------------------------------------------------------------------------------------------
//                mcpUrlUnits.ts - Encoded units of a URL that are masked whole
// ------------------------------------------------------------------------------------------------

import { isIPv4 } from 'node:net';
import type { RawCharacter, RawSpan, UrlLayout } from './mcpUrlLayout.js';

export type UnitSpan = readonly [number, number];
// How the parser prints the configured host. A plain host prints character for
// character. In a mapped host, escapes and IDNA mappings move label
// boundaries, so `from` and `to` bound the printed labels the value can reach.
export type CursorHost =
  | { readonly kind: 'none' | 'address' }
  | { readonly kind: 'plain'; readonly characters: readonly RawCharacter[] }
  | { readonly kind: 'mapped'; readonly field: RawSpan; readonly from: number; readonly to: number };
export type UrlUnits = {
  readonly address?: UnitSpan;
  readonly port?: UnitSpan;
  readonly widen: (from: number, to: number) => UnitSpan;
  readonly hostSupplied: (overlaps: (span: RawSpan) => boolean) => UnitSpan[];
};

// Printable ASCII other than an escape introducer reaches the printed host
// unchanged apart from case.
const plain = (character: string) => character > ' ' && character < '\x7f' && character !== '%';

export function cursorHost(layout: UrlLayout, url: URL, offset: number, end: number): CursorHost {
  const field = layout.fields.host;
  if (!field || !url.host) return { kind: 'none' };
  if (url.hostname.startsWith('[') || isIPv4(url.hostname)) return { kind: 'address' };
  const characters = layout.characters(field);
  const printed = (part: readonly RawCharacter[]) => {
    const text = part.map(({ char }) => char).join('');
    return layout.special ? text.toLowerCase() : text;
  };
  if (characters.every(({ char }) => plain(char)) && printed(characters) === url.hostname) return { kind: 'plain', characters };
  // Whole plain labels at either end print as written; everything between them is one region.
  const host = url.hostname;
  let head = 0;
  for (let at = 0; at < characters.length && plain(characters[at]!.char); at++) if (characters[at]!.char === '.') head = at + 1;
  let tail = characters.length;
  for (let at = characters.length - 1; at >= head && plain(characters[at]!.char); at--) if (characters[at]!.char === '.') tail = at;
  const prefix = printed(characters.slice(0, head));
  const suffix = printed(characters.slice(tail));
  if (!host.startsWith(prefix) || !host.endsWith(suffix) || prefix.length + suffix.length > host.length) {
    return { kind: 'mapped', field, from: 0, to: host.length };
  }
  const label = (position: number): UnitSpan => {
    const next = host.indexOf('.', position);
    return [host.lastIndexOf('.', position - 1) + 1, next < 0 ? host.length : next];
  };
  let from = host.length;
  let to = 0;
  for (const [at, { index, char }] of characters.entries()) {
    if (index < offset || index >= end || (char === '.' && (at < head || at >= tail))) continue;
    const [start, stop] = at < head ? label(at) : at >= tail ? label(host.length - characters.length + at)
      : [prefix.length, host.length - suffix.length];
    from = Math.min(from, start);
    to = Math.max(to, stop);
  }
  return { kind: 'mapped', field, from: Math.min(from, to), to };
}

// An escape of a UTF-8 lead byte takes the continuation escapes it expects;
// every other escape is a unit of its own.
function escapeUnits(href: string) {
  const units: UnitSpan[] = [];
  for (const match of href.matchAll(/(?:%[\da-f]{2})+/giu)) {
    let start = match.index;
    let expected = 0;
    for (let at = match.index; at < match.index + match[0].length; at += 3) {
      const byte = parseInt(href.slice(at + 1, at + 3), 16);
      if (expected > 0 && (byte & 0xc0) === 0x80) {
        expected--;
        continue;
      }
      if (at > start) units.push([start, at]);
      start = at;
      expected = byte >= 0xf8 ? 0 : byte >= 0xf0 ? 3 : byte >= 0xe0 ? 2 : byte >= 0xc0 ? 1 : 0;
    }
    units.push([start, match.index + match[0].length]);
  }
  return units;
}

// A percent escape with the rest of its UTF-8 sequence, an IP address, a port
// and a punycode label each come from the parser as one unit.
export function cursorUrlUnits(url: URL, host: CursorHost): UrlUnits {
  const href = url.href;
  const units = escapeUnits(href);
  let address: UnitSpan | undefined;
  let port: UnitSpan | undefined;
  let hostStart = -1;
  if (url.host && href.startsWith(url.protocol + '//')) {
    const userinfo = url.username.length + (url.password ? url.password.length + 1 : 0);
    hostStart = url.protocol.length + 2 + (url.username || url.password ? userinfo + 1 : 0);
    const hostEnd = hostStart + url.hostname.length;
    if (host.kind === 'address') address = [hostStart, hostEnd];
    if (host.kind === 'plain') {
      let labelStart = hostStart;
      for (const label of url.hostname.split('.')) {
        if (label.startsWith('xn--')) units.push([labelStart, labelStart + label.length]);
        labelStart += label.length + 1;
      }
    }
    if (url.port) port = [hostEnd + 1, hostEnd + 1 + url.port.length];
  }
  units.push(...[address, port].filter((span) => span !== undefined));
  const widen = (from: number, to: number): UnitSpan => {
    let start = from;
    let end = to;
    for (const [unitStart, unitEnd] of units) {
      if (unitStart < to && from < unitEnd) {
        start = Math.min(start, unitStart);
        end = Math.max(end, unitEnd);
      }
    }
    return [start, end];
  };
  return {
    address, port, widen,
    hostSupplied(overlaps) {
      if (hostStart < 0) return [];
      if (host.kind === 'mapped') return overlaps(host.field) ? [[hostStart + host.from, hostStart + host.to]] : [];
      if (host.kind !== 'plain') return [];
      return host.characters.flatMap(({ index, char }, at) => char !== '.' && overlaps({ from: index, to: index + 1 })
        ? [widen(hostStart + at, hostStart + at + 1)] : []);
    },
  };
}
