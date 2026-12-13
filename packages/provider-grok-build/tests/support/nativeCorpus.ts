// ------------------------------------------------------------------------------------------------
//                nativeCorpus.ts - Enumerate native fields by schema and recorded payload shape
// ------------------------------------------------------------------------------------------------

import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { type GrokBuildJson, type GrokBuildRecordedStep } from '@agen-ai/provider-grok-build/testing';

export type CorpusPath = readonly (string | number)[];
export type CorpusFixture = {
  readonly initialize?: GrokBuildJson;
  readonly promptError?: GrokBuildJson;
  readonly surface?: { readonly trust: GrokBuildJson; readonly steer: GrokBuildJson; readonly skills: GrokBuildJson };
  readonly sessionNew?: GrokBuildJson;
  readonly setReasoningEffort?: GrokBuildJson;
  readonly turn?: readonly GrokBuildRecordedStep[];
  readonly sessionInfo?: GrokBuildJson[];
  readonly fork?: GrokBuildJson;
  readonly load?: GrokBuildJson;
  readonly examples?: { readonly exactNativeOutput?: GrokBuildJson };
};
const root = new URL('../../fixtures/', import.meta.url);
type Shape = {
  readonly $ref?: string;
  readonly anyOf?: readonly Shape[];
  readonly oneOf?: readonly Shape[];
  readonly allOf?: readonly Shape[];
  readonly enum?: unknown[];
  readonly const?: unknown;
  readonly discriminator?: { readonly propertyName: string };
  readonly properties?: Readonly<Record<string, Shape>>;
};
export const acpTransportSchemaRoot = new URL('schema/',
  pathToFileURL(createRequire(import.meta.url).resolve('@agen-ai/acp-transport/package.json')));
const schema = JSON.parse(readFileSync(new URL('v0.11.4/schema.unstable.json', acpTransportSchemaRoot), 'utf8')) as unknown;
const schemaTags = new Set<string>();
const schemaDefinitions = new Map<string, Set<string>>();

export function object(value: unknown): Record<string, GrokBuildJson> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, GrokBuildJson> : {};
}

export function* shapeEntries(value: unknown, path: CorpusPath = []): Iterable<readonly [CorpusPath, unknown]> {
  yield [path, value];
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) yield* shapeEntries(entry, [...path, index]);
  } else {
    for (const [key, entry] of Object.entries(object(value))) yield* shapeEntries(entry, [...path, key]);
  }
}

function* enumValues(shape: Shape, seen = new Set<Shape>()): Iterable<string> {
  if (seen.has(shape)) return;
  seen.add(shape);
  for (const value of shape.enum ?? [shape.const]) if (typeof value === 'string') yield value;
  for (const part of [...shape.anyOf ?? [], ...shape.oneOf ?? [], ...shape.allOf ?? []]) yield* enumValues(part, seen);
  if (shape.$ref?.startsWith('#/')) {
    const target = leafAt(schema, shape.$ref.slice(2).split('/').map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~')));
    if (target && typeof target === 'object') yield* enumValues(target as Shape, seen);
  }
}

for (const [, schemaValue] of shapeEntries(schema)) {
  const shape = schemaValue as Shape | undefined;
  if (shape?.discriminator) schemaTags.add(shape.discriminator.propertyName);
  for (const [key, property] of Object.entries(shape?.properties ?? {})) {
    const values = [...enumValues(property)];
    if (values.length === 0) continue;
    const known = schemaDefinitions.get(key) ?? new Set();
    values.forEach((value) => known.add(value));
    schemaDefinitions.set(key, known);
  }
}
export function isWireClassification(key: string | number | undefined, value: unknown): value is string {
  if (typeof key !== 'string' || typeof value !== 'string') return false;
  return schemaTags.has(key) || schemaDefinitions.get(key)?.has(value) === true
    || /(?:^|[_/])(?:type|kind|variant|status|reason|outcome|mode|event_name)$|(?:Type|Kind|Variant|Mode|Status|Reason|Outcome|Category|Update)$/u.test(key)
    || ['method', 'category', 'priority', 'role'].includes(key);
}

export function* corpusCasePaths(value: unknown, kind: 'strings' | 'classifications' | 'objects'): Iterable<CorpusPath> {
  for (const [path, entry] of shapeEntries(value)) {
    if (kind === 'strings' && typeof entry === 'string') yield path;
    else if (kind === 'classifications' && isWireClassification(path.at(-1), entry)) yield path;
    else if (kind === 'objects' && entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      yield [...path, 'fixture_additive_field'];
    }
  }
}

/** Every inbound string position that the public recording runner can replay. */
export function credentialReplayCases(fixture: CorpusFixture): readonly { path: CorpusPath; placement: 'spaced' | 'glued' }[] {
  const paths = [...corpusCasePaths(fixture, 'strings')].filter((path) =>
    (['initialize', 'sessionNew', 'setReasoningEffort', 'sessionInfo', 'promptError', 'turn', 'surface'].includes(String(path[0]))
      && !path.includes('answer')) || (path[0] === 'fork' && path[1] === 'result')
      || (path[0] === 'examples' && path[1] === 'exactNativeOutput'));
  return paths.flatMap((path) => {
    const binding = ['sessionNew.sessionId', 'fork.result.newSessionId'].includes(path.join('.'));
    return binding ? [{ path, placement: 'spaced' }, { path, placement: 'glued' }] : [{ path, placement: 'spaced' }];
  });
}

export function leafAt(value: unknown, path: CorpusPath): unknown {
  return path.reduce<unknown>((item, key) => Array.isArray(item) ? item[Number(key)] : object(item)[String(key)], value);
}

export function replaceCorpusValue<Value>(value: Value, path: CorpusPath, leaf: GrokBuildJson): Value {
  const changed = structuredClone(value);
  const parent = leafAt(changed, path.slice(0, -1));
  const key = path.at(-1)!;
  if (Array.isArray(parent)) parent[Number(key)] = leaf;
  else object(parent)[String(key)] = leaf;
  return changed;
}

export function corpusFixtures(): readonly Readonly<{ file: string; fixture: CorpusFixture }>[] {
  return readdirSync(root, { recursive: true }).map(String).filter((file) => file.endsWith('.json')).sort()
    .map((file) => ({ file, fixture: JSON.parse(readFileSync(new URL(file, root), 'utf8')) as CorpusFixture }));
}
