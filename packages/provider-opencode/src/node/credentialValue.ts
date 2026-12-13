import { OPENCODE_REFERENCE } from './configurationDocuments.js';
import type { OpenCodeCredentialSpelling } from './credentialNames.js';

export type OpenCodeValueSpan = readonly [start: number, end: number];

/**
 * Offsets index the decoded string. Untagged positions are configured text. Raw spans
 * record bytes supplied by the process or a substituted file, including across an escape.
 */
export type OpenCodeValueOrigin = readonly OpenCodeValueSpan[];
export type OpenCodeWrittenRange = Readonly<{ span: OpenCodeValueSpan; writtenStart: number }>;

export type OpenCodeValueAlignment = Readonly<{ origin: OpenCodeValueOrigin; ranges: readonly OpenCodeWrittenRange[] }>;

type ReportReference = Readonly<{ kind: 'env' | 'file'; name: string }>;
type ReportAlignment = OpenCodeValueAlignment & Readonly<{
  substitutions: readonly Readonly<{ span: OpenCodeValueSpan; references: readonly ReportReference[] }>[];
}>;

/**
 * Find the literal anchors that are on the same bytes in every valid alignment. Greedy placements from either end
 * give their earliest and latest positions. Only the substitutions between successive anchors can be untraced.
 */
export function openCodeReportAlignment(template: string, value: string): ReportAlignment | undefined {
  const literals: { text: string; start: number }[] = [];
  const references: ReportReference[] = [];
  let end = 0;
  for (const reference of template.matchAll(OPENCODE_REFERENCE)) {
    literals.push({ text: template.slice(end, reference.index), start: end });
    references.push({ kind: reference[1] === 'env' ? 'env' : 'file', name: reference[2]! });
    end = reference.index + reference[0].length;
  }
  if (!references.length) return undefined;
  literals.push({ text: template.slice(end), start: end });

  const last = literals.length - 1;
  const firstText = literals[0]!.text;
  const lastText = literals[last]!.text;
  const lastStart = value.length - lastText.length;
  if (!value.startsWith(firstText) || !value.endsWith(lastText) || firstText.length > lastStart) return undefined;
  const earliest = [0];
  let next = firstText.length;
  for (let index = 1; index < last; index += 1) {
    const { text } = literals[index]!;
    const start = value.indexOf(text, next);
    if (start < 0 || start + text.length > lastStart) return undefined;
    earliest.push(start);
    next = start + text.length;
  }
  earliest.push(lastStart);

  const latest = [...earliest];
  for (let index = last - 1; index > 0; index -= 1) {
    const { text } = literals[index]!;
    latest[index] = value.lastIndexOf(text, latest[index + 1]! - text.length);
  }

  const origin: OpenCodeValueSpan[] = [];
  const ranges: OpenCodeWrittenRange[] = [];
  const substitutions: ReportAlignment['substitutions'][number][] = [];
  let previous = 0;
  let after = 0;
  for (const [index, { text, start: writtenStart }] of literals.entries()) {
    const start = earliest[index]!;
    if (start !== latest[index]) continue;
    if (index > 0) {
      const span = [after, start] as const;
      substitutions.push({ span, references: references.slice(previous, index) });
      if (after < start) origin.push(span);
    }
    after = start + text.length;
    if (text.length) ranges.push({ span: [start, after], writtenStart });
    previous = index;
  }
  return { origin, ranges, substitutions };
}


function boundary(offsets: readonly number[], target: number): number {
  let first = 0;
  let end = offsets.length;
  while (first < end) {
    const middle = Math.floor((first + end) / 2);
    if (offsets[middle]! < target) first = middle + 1;
    else end = middle;
  }
  return first;
}

/** Keep the origin of each position when slicing a value or projecting through a decoder. */
export function openCodeProjectOrigin(origin: OpenCodeValueOrigin | undefined, start: number, end: number,
  spelling?: OpenCodeCredentialSpelling): OpenCodeValueOrigin | undefined {
  if (!origin?.length) return undefined;
  const positions = origin.flatMap(([from, to]): OpenCodeValueSpan[] => {
    if (from >= end || to <= start) return [];
    if (!spelling) return [[Math.max(from, start) - start, Math.min(to, end) - start]];
    const { offsets } = spelling;
    const first = Math.max(0, boundary(offsets, from - start + 1) - 1);
    const last = boundary(offsets, to - start);
    const afterUnit = last < offsets.length ? boundary(offsets, offsets[last]! + 1) - 1 : offsets.length - 1;
    return [[first, afterUnit]];
  });
  return positions.length ? positions : undefined;
}

/** Give reference grammar only the syntax OpenCode passed through from configured text. */
export function openCodeConfiguredSyntax(value: string, origin: OpenCodeValueOrigin | undefined): string {
  if (!origin?.length) return value;
  let end = 0;
  let syntax = '';
  for (const [from, to] of origin) {
    if (to <= end) continue;
    syntax += value.slice(end, from) + value.slice(Math.max(end, from), to).replace(/\S/gu, (unit) => unit.length === 2 ? '\u{10000}' : '\0');
    end = to;
  }
  return syntax + value.slice(end);
}

export const OPENCODE_NPM_REFERENCE = /(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}/gu;

/** Project npm's authored reference units through a component decoder. Literal and expanded dollars stay literal. */
export function openCodeNpmReferenceSyntax(value: string, authored: string, offsets?: readonly number[],
  raw: OpenCodeValueOrigin = []): string {
  let last = 0;
  let syntax = '';
  for (const match of authored.matchAll(OPENCODE_NPM_REFERENCE)) {
    const after = match.index + match[0].length;
    if (match[1] || raw.some(([from, to]) => from < after && to > match.index)) continue;
    const start = offsets?.indexOf(match.index) ?? match.index;
    const end = offsets?.lastIndexOf(after) ?? after;
    if (start < last || end - start < 4) continue;
    syntax += value.slice(last, start).replaceAll('$', '\0') + '${' + 'X'.repeat(end - start - 3) + '}';
    last = end;
  }
  return syntax + value.slice(last).replaceAll('$', '\0');
}
