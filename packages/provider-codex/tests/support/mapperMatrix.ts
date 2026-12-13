// ------------------------------------------------------------------------------------------------
//                mapperMatrix.ts - Where a newer Codex can change a message: Codex's schema and the recorded tags - Dependencies: mapperCodexSchema.json
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

import type { CodexAppServerInboundMessage } from '../../src/node/protocol.js';
import type { FieldPath } from './displayPlanting.js';
import { PRUNED_CODEX_SCHEMA } from './matrixSchemaPrune.js';

type Schema = Readonly<Record<string, unknown>>;
interface SchemaFile { readonly oneOf?: readonly Schema[]; readonly anyOf?: readonly Schema[]; readonly definitions: Readonly<Record<string, Schema>> }

const SCHEMA = JSON.parse(readFileSync(new URL(`./${PRUNED_CODEX_SCHEMA}`, import.meta.url), 'utf8')) as {
  readonly envelope: SchemaFile;
  readonly notifications: SchemaFile;
  readonly requests: SchemaFile;
};

export const UNKNOWN_VALUE = 'syntheticUnknownValue';
export const UNKNOWN_KIND = 'syntheticUnknownKind';
export const UNKNOWN_FIELD = 'syntheticUnknownField';
/** Every changed message carries this marker, so the events it produced can be told apart. */
export const UNKNOWN_MARKER = 'syntheticUnknown';

export type PositionKind = 'enum' | 'discriminator' | 'tag' | 'object';
export interface Position { readonly kind: PositionKind; readonly path: FieldPath }

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function resolved(schema: unknown, file: SchemaFile): Schema {
  let current = isObject(schema) ? schema : {};
  for (let depth = 0; typeof current.$ref === 'string' && depth < 32; depth += 1) {
    current = file.definitions[current.$ref.replace('#/definitions/', '')] ?? {};
  }
  return current;
}

const variantsOf = (schema: Schema, file: SchemaFile) =>
  [...(schema.oneOf ?? []) as unknown[], ...(schema.anyOf ?? []) as unknown[]].map((variant) => resolved(variant, file));
/** The values a schema allows, `const` being an enum of one. */
const enumOf = (schema: Schema): readonly unknown[] => 'const' in schema ? [schema.const] : Array.isArray(schema.enum) ? schema.enum : [];
const propertiesOf = (schema: Schema) => (isObject(schema.properties) ? schema.properties : {}) as Record<string, unknown>;

/** The property every object variant fixes to one value: an internally tagged union's discriminator. */
function tagOf(variants: readonly Schema[], file: SchemaFile): string | undefined {
  const objects = variants.filter((variant) => variant.type === 'object');
  if (objects.length < 2) return undefined;
  const candidates = Object.keys(propertiesOf(objects[0]!));
  return candidates.find((key) => objects.every((variant) => enumOf(resolved(propertiesOf(variant)[key], file)).length === 1));
}

function fits(value: unknown, schema: Schema, file: SchemaFile): boolean {
  const variants = variantsOf(schema, file);
  if (variants.length > 0) return variants.some((variant) => fits(value, variant, file));
  if (enumOf(schema).length > 0) return enumOf(schema).includes(value);
  const types = [schema.type].flat().filter((type): type is string => typeof type === 'string');
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'number' ? (Number.isInteger(value) ? 'integer' : 'number') : typeof value;
  if (types.length > 0 && !types.includes(type) && !(type === 'integer' && types.includes('number'))) return false;
  if (!isObject(value)) return true;
  const required = Array.isArray(schema.required) ? schema.required as string[] : [];
  return required.every((key) => key in value) && Object.entries(propertiesOf(schema)).every(([key, property]) => {
    const fixed = enumOf(resolved(property, file));
    return fixed.length !== 1 || !(key in value) || fixed[0] === value[key];
  });
}

function walk(value: unknown, schema: unknown, path: FieldPath, file: SchemaFile, out: Position[]): void {
  const current = resolved(schema, file);
  if (value === null || value === undefined) return;
  const variants = variantsOf(current, file);
  if (variants.length > 0) {
    const tag = tagOf(variants, file);
    if (tag !== undefined && isObject(value) && typeof value[tag] === 'string') {
      out.push({ kind: 'discriminator', path: [...path, tag] });
      const chosen = variants.find((variant) => enumOf(resolved(propertiesOf(variant)[tag], file)).includes(value[tag]));
      return walk(value, chosen ?? {}, path, file, out);
    }
    const keys = isObject(value) ? Object.keys(value) : [];
    const external = keys.length === 1 ? variants.find((variant) => variant.additionalProperties === false
      && Array.isArray(variant.required) && variant.required.length === 1 && variant.required[0] === keys[0]) : undefined;
    if (external) {
      out.push({ kind: 'tag', path: [...path, keys[0]!] }, { kind: 'object', path });
      return walk((value as Record<string, unknown>)[keys[0]!], propertiesOf(external)[keys[0]!], [...path, keys[0]!], file, out);
    }
    if (typeof value === 'string' && variants.flatMap(enumOf).includes(value)) return void out.push({ kind: 'enum', path });
    const chosen = variants.find((variant) => fits(value, variant, file));
    return chosen ? walk(value, chosen, path, file, out) : undefined;
  }
  if (Array.isArray(current.allOf)) return current.allOf.forEach((part) => walk(value, part, path, file, out));
  if (typeof value === 'string') return enumOf(current).includes(value) ? void out.push({ kind: 'enum', path }) : undefined;
  if (Array.isArray(value)) return value.forEach((entry, index) => walk(entry, current.items, [...path, index], file, out));
  if (!isObject(value)) return;
  out.push({ kind: 'object', path });
  const additional = isObject(current.additionalProperties) ? current.additionalProperties : undefined;
  for (const [key, entry] of Object.entries(value)) {
    const property = propertiesOf(current)[key] ?? additional;
    if (property !== undefined) walk(entry, property, [...path, key], file, out);
  }
}

const TAG_NAME = /^(?:type|kind|variant|status|stop_reason|phase|mode|role|decision|effort|scope|code|personality|action|source)$|[a-z](?:Type|Kind|Status|Mode|Policy|Reviewer|Effort|Scope|View|Flags)$/u;

/** Recorded values that act as tags, schema or not: tag-named strings, and the members of mixed string-or-object unions. */
function recordedTags(value: unknown, path: FieldPath, out: Position[]): void {
  if (Array.isArray(value)) {
    const mixed = value.some((entry) => typeof entry === 'string') && value.some((entry) => isObject(entry) && Object.keys(entry).length === 1);
    value.forEach((entry, index) => {
      if (mixed && typeof entry === 'string') out.push({ kind: 'enum', path: [...path, index] });
      else if (mixed && isObject(entry) && Object.keys(entry).length === 1) out.push({ kind: 'tag', path: [...path, index, Object.keys(entry)[0]!] });
      recordedTags(entry, [...path, index], out);
    });
  } else if (isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === 'string' && TAG_NAME.test(key)) out.push({ kind: 'enum', path: [...path, key] });
      if (Array.isArray(entry) && TAG_NAME.test(key)) entry.forEach((flag, index) => typeof flag === 'string' && out.push({ kind: 'enum', path: [...path, key, index] }));
      recordedTags(entry, [...path, key], out);
    }
  }
}

const unique = (positions: readonly Position[]) => {
  const paths = positions.map((position) => JSON.stringify(position.path));
  return positions.filter((_position, index) => paths.indexOf(paths[index]!) === index);
};

/** The JSON-RPC envelope's objects in any message: the message itself, and an error response's error. */
export function envelopePositions(message: CodexAppServerInboundMessage): readonly Position[] {
  const positions: Position[] = [];
  walk(message, { anyOf: SCHEMA.envelope.anyOf }, [], SCHEMA.envelope, positions);
  return unique(positions.filter((position) => position.path.length === 0 || position.path[0] !== 'params'));
}

/** Every position a newer Codex could change: the envelope, every object, enum, discriminator and tag of the schema, and recorded tags. */
export function schemaPositions(message: CodexAppServerInboundMessage): readonly Position[] {
  const file = 'id' in message ? SCHEMA.requests : SCHEMA.notifications;
  const method = (message as { method: string }).method;
  const variant = file.oneOf?.find((candidate) => enumOf(resolved(propertiesOf(candidate).method, file)).includes(method));
  const positions: Position[] = [...envelopePositions(message)];
  if (variant) walk((message as { params?: unknown }).params, propertiesOf(variant).params, ['params'], file, positions);
  recordedTags((message as { params?: unknown }).params, ['params'], positions);
  return unique(positions);
}

/** The message with the position changed as a newer Codex could: an unknown value, kind or field. */
export function changedMessage<Message>(message: Message, position: Position): Message {
  const copy = structuredClone(message) as unknown as Record<string, unknown>;
  const parent = position.path.slice(0, -1).reduce<unknown>((value, key) => (value as Record<string | number, unknown>)[key], copy) as Record<string | number, unknown>;
  const key = position.path.at(-1)!;
  if (position.kind === 'enum') parent[key] = UNKNOWN_VALUE;
  else if (position.kind === 'discriminator') parent[key] = UNKNOWN_KIND;
  else if (position.kind === 'tag') {
    parent[UNKNOWN_KIND] = parent[key];
    delete parent[key];
  } else {
    const target = position.path.reduce<unknown>((value, step) => (value as Record<string | number, unknown>)[step], copy) as Record<string, unknown>;
    target[UNKNOWN_FIELD] = { [`${UNKNOWN_MARKER}Nested`]: UNKNOWN_VALUE };
  }
  return copy as unknown as Message;
}

/** The value a position held before it was changed: the classification the change takes away. */
export function originalAt(message: CodexAppServerInboundMessage, position: Position): unknown {
  if (position.kind === 'object') return undefined;
  if (position.kind === 'tag') return position.path.at(-1);
  return position.path.reduce<unknown>((value, key) => (value as Record<string | number, unknown>)?.[key], message);
}
