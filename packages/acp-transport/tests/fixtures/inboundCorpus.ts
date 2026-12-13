// ------------------------------------------------------------------------------------------------
//                inboundCorpus.ts - Recorded payload and discriminator enumeration
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

export type Path = readonly (number | string)[];
type RecordValue = Record<string, unknown>;
type Shape = {
  $ref?: string;
  const?: unknown;
  enum?: unknown[];
  items?: Shape;
  additionalProperties?: Shape | boolean;
  properties?: Record<string, Shape>;
  discriminator?: { propertyName: string };
  allOf?: Shape[];
  anyOf?: Shape[];
  oneOf?: Shape[];
};
export type Example = {
  method: string;
  kind: 'notification' | 'reverse' | 'response' | 'error';
  value: unknown;
};

const recordedDir = new URL('../../../provider-grok-build/fixtures/', import.meta.url);
const recorded = readdirSync(recordedDir, { recursive: true }).map(String).filter((file) => file.endsWith('.json')).sort();
const { $defs: definitions } = JSON.parse(readFileSync(
  new URL('../../schema/v0.11.4/schema.unstable.json', import.meta.url), 'utf8',
)) as { $defs: Record<string, Shape> };
const future = 'future_corpus_variant';
export function readObject(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
}

export function* examples(): Iterable<Example> {
  yield { method: 'session/prompt', kind: 'error', value: { code: -32602, message: 'Invalid params', data: { expected: 'prompt' } } };
  for (const file of recorded) {
    const fixture = readObject(JSON.parse(readFileSync(new URL(file, recordedDir), 'utf8')));
    for (const [name, method] of [
      ['initialize', 'initialize'], ['sessionNew', 'session/new'], ['setReasoningEffort', 'session/set_config_option'],
    ] as const) {
      if (fixture[name]) yield { method, kind: 'response', value: fixture[name] };
    }
    if (Array.isArray(fixture.sessionInfo)) {
      for (const value of fixture.sessionInfo) yield { method: '_x.ai/session/info', kind: 'response', value };
    }
    if (fixture.fork) yield { method: '_x.ai/session/fork', kind: 'response', value: readObject(fixture.fork).result };
    if (fixture.sessionNew) {
      const { sessionId: _sessionId, ...state } = readObject(fixture.sessionNew);
      yield { method: 'session/load', kind: 'response', value: state };
    }
    for (const step of Array.isArray(fixture.turn) ? fixture.turn : []) {
      for (const [key, kind] of [['notify', 'notification'], ['request', 'reverse']] as const) {
        const { method, params } = readObject(readObject(step)[key]);
        if (typeof method === 'string') yield { method, kind, value: params };
      }
      if (step.response) yield { method: 'session/prompt', kind: 'response', value: step.response };
    }
  }
}

export function* fieldPaths(value: unknown, path: Path = []): Iterable<Path> {
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) yield* fieldPaths(entry, [...path, index]);
  } else if (value && typeof value === 'object') {
    yield [...path, 'future_corpus_field'];
    for (const [key, entry] of Object.entries(value)) yield* fieldPaths(entry, [...path, key]);
  }
}

function* variantPaths(value: unknown, shape: Shape, path: Path = []): Iterable<Path> {
  if (shape.$ref) {
    const referenced = definitions[shape.$ref.slice('#/$defs/'.length)];
    if (referenced) yield* variantPaths(value, referenced, path);
  }
  if (typeof value === 'string' && (shape.const === value || shape.enum?.includes(value))) yield path;
  if (shape.discriminator && typeof readObject(value)[shape.discriminator.propertyName] === 'string') {
    yield [...path, shape.discriminator.propertyName];
  }
  for (const branch of [...(shape.oneOf ?? []), ...(shape.anyOf ?? []), ...(shape.allOf ?? [])]) {
    const field = shape.discriminator?.propertyName;
    if (field && branch.properties?.[field]?.const !== readObject(value)[field]) continue;
    yield* variantPaths(value, branch, path);
  }
  if (Array.isArray(value) && shape.items) {
    for (const [index, entry] of value.entries()) yield* variantPaths(entry, shape.items, [...path, index]);
  }
  for (const [key, entry] of Object.entries(readObject(value))) {
    const field = shape.properties?.[key] ?? shape.additionalProperties;
    if (field && typeof field !== 'boolean') yield* variantPaths(entry, field, [...path, key]);
  }
}

// Grok extension payloads have no vendored schema. Exercise their recorded discriminators.
function* extensionVariantPaths(value: unknown, path: Path = []): Iterable<Path> {
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) yield* extensionVariantPaths(entry, [...path, index]);
  }
  for (const [key, entry] of Object.entries(readObject(value))) {
    if (typeof entry === 'string' && ['sessionUpdate', 'status', 'kind', 'type', 'outcome', 'event_name'].includes(key)) {
      yield [...path, key];
    }
    yield* extensionVariantPaths(entry, [...path, key]);
  }
}

export function replace(value: unknown, path: Path): unknown {
  const copy = structuredClone(value);
  const terminal = path.at(-1);
  if (terminal === undefined) return future;
  const parent = path.slice(0, -1).reduce<unknown>(
    (current, key) => Array.isArray(current) ? current[Number(key)] : readObject(current)[key], copy,
  );
  if (Array.isArray(parent)) parent[Number(terminal)] = future;
  else readObject(parent)[terminal] = future;
  return copy;
}

function definition(example: Example): Shape {
  const byMethod: Readonly<Record<string, string>> = {
    'session/update': 'SessionNotification',
    'session/request_permission': 'RequestPermissionRequest',
    initialize: 'InitializeResponse',
    'session/new': 'NewSessionResponse',
    'session/load': 'LoadSessionResponse',
    'session/set_config_option': 'SetSessionConfigOptionResponse',
    'session/prompt': 'PromptResponse',
  };
  const name = byMethod[example.method];
  assert.ok(name && definitions[name], `Schema shape for ${example.kind} ${example.method}`);
  return definitions[name];
}


export function discriminators(example: Example): Iterable<Path> {
  if (example.method.startsWith('_') || example.kind === 'error') return extensionVariantPaths(example.value);
  const paths = [...variantPaths(example.value, definition(example))];
  // These vendor fields are deliberately opaque in the pinned ACP schema.
  for (const path of extensionVariantPaths(example.value)) {
    if (path.some((key) => key === 'rawInput' || key === 'rawOutput' || key === '_meta')) paths.push(path);
  }
  return new Map(paths.map((path) => [JSON.stringify(path), path])).values();
}
