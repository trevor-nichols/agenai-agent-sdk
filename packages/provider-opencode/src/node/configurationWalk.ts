// ------------------------------------------------------------------------------------------------
//                configurationWalk.ts - Where references sit in a file as written, and what an attached server's report holds there (item 6) - Dependencies: configurationDocuments
// ------------------------------------------------------------------------------------------------

import { OPENCODE_CONFIGURATION_DEPTH, OPENCODE_REFERENCE, type OpenCodeConfigurationJson as Json } from './configurationDocuments.js';

const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;

/** One reference as written, and what OpenCode put in its place. */
export type OpenCodeSubstitution = Readonly<{ kind: 'env' | 'file'; name: string; value: string }>;

/** Where a reference is written: its path, the key it is under (an array's own key for its entries), and the map entry it is. */
export type OpenCodeReferencePosition = Readonly<{
  path: readonly (string | number)[];
  key: string;
  /** In a map that holds credentials beside ordinary values: which, and the entry's key. */
  map?: Readonly<{ kind: OpenCodeMixedMap; entry: string }>;
  /** A reference in a map key, which OpenCode substitutes too (the key is `key`). */
  site?: 'key';
}>;

type Classify = (position: OpenCodeReferencePosition, substitution: OpenCodeSubstitution) => Readonly<{ secret: boolean; anyLength: boolean }>;

/**
 * The maps that hold credentials beside ordinary values, by the key OpenCode reads them under: request headers, the
 * query parameters OpenAI's, Azure's and Venice's loaders send (`queryParams`), and a local MCP server's environment.
 */
export const OPENCODE_MIXED_MAPS = Object.freeze({ headers: 'headers', queryParams: 'query', environment: 'environment', env: 'environment' } as const);
export type OpenCodeMixedMap = (typeof OPENCODE_MIXED_MAPS)[keyof typeof OPENCODE_MIXED_MAPS];
const MAPS: Readonly<Record<string, OpenCodeMixedMap>> = OPENCODE_MIXED_MAPS;

/** Every string a document holds as written, map keys included, with its position. Returns how many values lie too deep to walk. */
export function openCodeWrittenStrings(written: Json, visit: (text: string, position: OpenCodeReferencePosition) => void): number {
  let skipped = 0;
  const walk = (value: unknown, path: (string | number)[], key: string, map: OpenCodeReferencePosition['map'], depth: number) => {
    if (depth > OPENCODE_CONFIGURATION_DEPTH) {
      if (typeof value === 'string' || (value !== null && typeof value === 'object')) skipped += 1;
      return;
    }
    if (typeof value === 'string') visit(value, { path: [...path], key, ...(map ? { map } : {}) });
    else if (Array.isArray(value)) value.forEach((entry, index) => walk(entry, [...path, index], key, map, depth + 1));
    else {
      const object = record(value);
      const kind = Object.hasOwn(MAPS, key) ? MAPS[key] : undefined;
      for (const [name, entry] of Object.entries(object ?? {})) {
        visit(name, { path: [...path, name], key: name, site: 'key' });
        walk(entry, [...path, name], name, kind && typeof entry === 'string' ? { kind, entry: name } : undefined, depth + 1);
      }
    }
  };
  walk(written, [], '', undefined, 0);
  return skipped;
}

/** The literal text around and between `template`'s references, and the references. */
function parts(template: string) {
  const split = template.split(OPENCODE_REFERENCE);
  return {
    literals: split.filter((_, index) => index % 3 === 0),
    references: split.flatMap((_, index) => (index % 3 === 1 ? [{ kind: split[index] as 'env' | 'file', name: split[index + 1]! }] : [])),
  };
}

/** Every way (up to two) `reported` splits into `template`'s literals and values: one is unambiguous. */
function splits(literals: readonly string[], reported: string): readonly (readonly string[])[] {
  const first = literals[0]!;
  const last = literals.at(-1)!;
  if (!reported.startsWith(first) || reported.length < first.length + (literals.length > 1 ? last.length : 0)) return [];
  const found: string[][] = [];
  const search = (at: number, index: number, values: string[]) => {
    if (found.length >= 2) return;
    if (index === literals.length - 1) {
      if (reported.endsWith(last) && reported.length - last.length >= at) found.push([...values, reported.slice(at, reported.length - last.length)]);
      return;
    }
    const literal = literals[index]!;
    for (let next = reported.indexOf(literal, at); next >= 0 && found.length < 2; next = reported.indexOf(literal, next + 1)) {
      search(next + literal.length, index + 1, [...values, reported.slice(at, next)]);
      if (next >= reported.length) break;
    }
  };
  if (literals.length === 1) return reported === first ? [[]] : [];
  search(first.length, 1, []);
  return found;
}

/** Whether `reported` is what `template` can become once OpenCode substitutes its references. */
export const openCodeProduces = (template: string, reported: string): boolean =>
  template === reported || (parts(template).references.length > 0 && splits(parts(template).literals, reported).length > 0);

/** What the report holds at exactly `path`, with no section renamed or reshaped. */
function at(node: unknown, path: readonly (string | number)[]): unknown {
  let current = node;
  for (const key of path) {
    if (typeof key === 'number') current = Array.isArray(current) ? current[key] : undefined;
    else current = record(current) && Object.hasOwn(record(current)!, key) ? record(current)![key] : undefined;
    if (current === undefined) return undefined;
  }
  return current;
}

/**
 * Attach mode, where the provider cannot know the server's environment: what OpenCode substituted, read off its report
 * only at the very position the reference is written. OpenCode renames and reshapes sections in its report, so a
 * reference whose position the report does not hold, one in a map key, or one whose value the report does not resolve
 * there is untraced. Where several references split the reported value ambiguously, the span they cover is protected
 * when any of them is a credential, and stays untraced, since no single value is known.
 */
export function openCodeReportedSubstitutions(written: Json, reported: Json, classify: Classify) {
  const credentials: { value: string; anyLength: boolean }[] = [];
  let untraced = 0;
  const skipped = openCodeWrittenStrings(written, (text, position) => {
    const { literals, references } = parts(text);
    if (references.length === 0) return;
    const shown = position.site === 'key' ? undefined : at(reported, position.path);
    if (typeof shown !== 'string') {
      untraced += 1;
      return;
    }
    if (shown === text) return;
    const found = splits(literals, shown);
    if (found.length === 1) {
      references.forEach((reference, index) => {
        const verdict = classify(position, { ...reference, value: found[0]![index]! });
        if (verdict.secret) credentials.push({ value: found[0]![index]!, anyLength: verdict.anyLength });
      });
      return;
    }
    untraced += 1;
    const verdicts = references.map((reference) => classify(position, { ...reference, value: '' }));
    if (found.length === 2 && verdicts.some(({ secret }) => secret)) {
      credentials.push({ value: shown.slice(literals[0]!.length, shown.length - literals.at(-1)!.length),
        anyLength: verdicts.some(({ secret, anyLength }) => secret && anyLength) });
    }
  });
  return { credentials, untraced: untraced + skipped };
}
