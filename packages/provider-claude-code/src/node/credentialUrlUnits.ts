// ------------------------------------------------------------------------------------------------
//                credentialUrlUnits.ts - The units of each text Claude Code builds from a URL a value supplies (checklist 6)
// ------------------------------------------------------------------------------------------------
// A text the WHATWG parser writes is made of units: a percent escape with the rest of its UTF-8
// sequence, a punycode label, an IP address, a port, and each other character. A value supplies a unit
// of a text when a twin (credentialUrlTwins.ts) changes it, compared unit by unit so the edges of a
// difference are never trusted inside one; when the value overlaps it and the twin cannot vary it (an
// address, a port, a punycode label, or an escape or separator it leads or trails the changed units
// with); and the text's supplied units are masked whole. Units are judged in the parser's output, after
// its normalisation, so a fullwidth digit is a digit of the address it becomes.

import { isIPv4 } from 'node:net';

import type { ClaudeCodeUrlField, ClaudeCodeUrlLayout } from './credentialUrlTwins.js';

type Kind = 'address' | 'port' | 'label' | 'escape' | 'character';
type Unit = Readonly<{ from: number; to: number; kind: Kind; label?: number }>;

/** What of the parsed URL a value overlaps: whether its address and its port, and which host labels (by position). */
export interface ClaudeCodeUrlOverlap {
  readonly address: boolean;
  readonly port: boolean;
  readonly labels: ReadonlySet<number>;
  /** The value's characters in each field, as units of the definition, the address, port and punycode labels each one; a default port, which the parser drops, none. */
  readonly raw: readonly (Unit & Readonly<{ field: ClaudeCodeUrlField }>)[];
}

const byteAt = (text: string, at: number) => (/^%[\da-f]{2}$/iu.test(text.slice(at, at + 3)) ? parseInt(text.slice(at + 1, at + 3), 16) : undefined);

/** The end of the escape sequence at `at`: its lead escape and the continuation escapes its UTF-8 length allows. */
function escapeEnd(text: string, at: number): number {
  const lead = byteAt(text, at)!;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  let end = at + 3;
  for (let count = 1; count < length && ((byteAt(text, end) ?? 0) & 0xc0) === 0x80; count++) end += 3;
  return end;
}

/** `text` as units, each of `fixed` one. */
function split(text: string, fixed: readonly Unit[]): Unit[] {
  const units: Unit[] = [];
  for (let at = 0; at < text.length;) {
    const unit = fixed.find((candidate) => candidate.from === at)
      ?? (byteAt(text, at) === undefined ? { from: at, to: at + String.fromCodePoint(text.codePointAt(at)!).length, kind: 'character' as const }
        : { from: at, to: escapeEnd(text, at), kind: 'escape' as const });
    // Every step advances: a fixed unit that is empty is read as one character, so the scan cannot stall.
    const step = unit.to > at ? unit : { from: at, to: at + 1, kind: 'character' as const };
    units.push(step);
    at = step.to;
  }
  return units;
}

const isAddress = (hostname: string) => isIPv4(hostname) || hostname.startsWith('[');

/** The address, the port and the punycode labels of `text`, a URL as the parser writes it. */
function hostUnits(text: string): Unit[] {
  let url: URL;
  try { url = new URL(text); } catch { return []; }
  if (!url.host) return [];
  const userinfo = url.username || url.password ? url.username.length + (url.password ? url.password.length + 1 : 0) + 1 : 0;
  const start = url.protocol.length + 2 + userinfo;
  const end = start + url.hostname.length;
  if (text.slice(start, end) !== url.hostname) return [];
  const units: Unit[] = [];
  if (isAddress(url.hostname)) units.push({ from: start, to: end, kind: 'address' });
  else {
    let at = start;
    url.hostname.split('.').forEach((label, index) => {
      if (label.startsWith('xn--')) units.push({ from: at, to: at + label.length, kind: 'label', label: index });
      at += label.length + 1;
    });
  }
  if (url.port) units.push({ from: end + 1, to: end + 1 + url.port.length, kind: 'port' });
  return units;
}

/** A host label separator as the parser reads one: a dot, an ideographic or fullwidth full stop, or its escape. */
const separator = (raw: string, at: number) => ('.\u3002\uFF0E\uFF61'.includes(raw[at]!) ? 1 : /^%2e$/iu.test(raw.slice(at, at + 3)) ? 3 : 0);

/**
 * What of `url` (parsed from `raw`) the value at `[offset, end)` overlaps, and its characters as units; undefined when the
 * definition's host labels do not line up with the parsed host's.
 */
export function claudeCodeUrlOverlap(raw: string, layout: ClaudeCodeUrlLayout, url: URL, offset: number, end: number): ClaudeCodeUrlOverlap | undefined {
  const inside = (span: Readonly<{ from: number; to: number }> | undefined) => span !== undefined && span.from < end && offset < span.to;
  const address = isAddress(url.hostname);
  const host = layout.fields.host;
  const labels = new Set<number>();
  const fixed: Unit[] = [];
  if (host && address) fixed.push({ ...host, kind: 'address' });
  if (host && !address) {
    const parsed = url.hostname.split('.');
    let [label, start] = [0, host.from];
    for (let at = host.from; at <= host.to;) {
      const width = at < host.to ? separator(raw, at) : 1;
      if (width === 0) { at++; continue; }
      if (inside({ from: start, to: at })) labels.add(label);
      if (parsed[label]?.startsWith('xn--')) fixed.push({ from: start, to: at, kind: 'label', label });
      [label, start, at] = [label + 1, at + width, at + width];
    }
    if (label !== parsed.length) return undefined;
  }
  const port = layout.fields.port;
  if (port && url.port) fixed.push({ ...port, kind: 'port' });
  const kept = new Set(layout.characters({ from: 0, to: raw.length }).map(({ index }) => index));
  const fields = Object.entries(layout.fields) as [ClaudeCodeUrlField, Readonly<{ from: number; to: number }> | undefined][];
  const units = split(raw, fixed).flatMap((unit) => {
    const field = fields.find(([, span]) => span && span.from <= unit.from && unit.from < span.to)?.[0];
    const keptInValue = Array.from({ length: unit.to - unit.from }, (_, k) => unit.from + k).some((index) => index >= offset && index < end && kept.has(index));
    return field && keptInValue && !(field === 'port' && !url.port) ? [{ ...unit, field }] : [];
  });
  return { address: address && inside(host), port: inside(port) && url.port !== '', labels, raw: units };
}

/**
 * What of `mine` (a text Claude builds from the URL, `theirs` the same text from a twin `twin` of the definition `raw`) the value
 * supplies, from its first supplied unit to its last: the units the twin changes, the units of the value the twin leaves unchanged
 * before and after them (among those in `fields`, the fields of the URL the text is built from), and the address, port and
 * punycode labels the value overlaps. `isUrl` says whether the text is a URL, with a host.
 */
export function claudeCodeSuppliedSpan(mine: string, theirs: string, isUrl: boolean, raw: string, twin: string, overlap: ClaudeCodeUrlOverlap,
  fields: ReadonlySet<ClaudeCodeUrlField>): string {
  const ours = split(mine, isUrl ? hostUnits(mine) : []);
  const other = split(theirs, isUrl ? hostUnits(theirs) : []);
  const same = (mineAt: number, theirsAt: number) => ours[mineAt]!.kind === other[theirsAt]!.kind
    && mine.slice(ours[mineAt]!.from, ours[mineAt]!.to) === theirs.slice(other[theirsAt]!.from, other[theirsAt]!.to);
  const shortest = Math.min(ours.length, other.length);
  let prefix = 0;
  while (prefix < shortest && same(prefix, prefix)) prefix++;
  let suffix = 0;
  while (suffix < shortest - prefix && same(ours.length - 1 - suffix, other.length - 1 - suffix)) suffix++;
  const picked: number[] = [];
  if (prefix < ours.length - suffix) {
    const own = overlap.raw.filter((unit) => fields.has(unit.field));
    const varied = own.map((unit) => unit.kind === 'address' || unit.kind === 'port' || unit.kind === 'label' || raw.slice(unit.from, unit.to) !== twin.slice(unit.from, unit.to));
    const [lead, trail] = varied.includes(true) ? [varied.indexOf(true), own.length - 1 - varied.lastIndexOf(true)] : [0, 0];
    // Dot segments the value begins with are removed by the parser's path normalisation: no printed unit stands for them.
    const segments = own.length === 0 ? 0 : /^(?:(?:\.|%2e){1,2}(?:\/|%2f))+/iu.exec(raw.slice(own[0]!.from))?.[0].length ?? 0;
    const dropped = own.filter((unit) => unit.to <= own[0]!.from + segments).length;
    for (let at = Math.max(0, prefix - Math.max(0, lead - dropped)); at < Math.min(ours.length, ours.length - suffix + trail); at++) picked.push(at);
  }
  ours.forEach((unit, at) => {
    if ((unit.kind === 'address' && overlap.address) || (unit.kind === 'port' && overlap.port) || (unit.kind === 'label' && overlap.labels.has(unit.label!))) picked.push(at);
  });
  return picked.length === 0 ? '' : mine.slice(ours[Math.min(...picked)]!.from, ours[Math.max(...picked)]!.to);
}
