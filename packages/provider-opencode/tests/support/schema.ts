// ------------------------------------------------------------------------------------------------
//                schema.ts - OpenCode's own OpenAPI document: its enum and discriminator positions, and where values meet them - Node test support
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

export type Schema = Readonly<Record<string, unknown>>;

export interface OpenApiOperation {
  readonly operationId?: string;
  readonly parameters?: readonly Readonly<{ schema?: Schema }>[];
  readonly responses?: Readonly<Record<string, Readonly<{ content?: Readonly<Record<string, Readonly<{ schema?: Schema }>>> }>>>;
}

export interface OpenApi {
  readonly paths: Readonly<Record<string, Readonly<Record<string, OpenApiOperation>>>>;
  readonly components: Readonly<{ schemas: Readonly<Record<string, Schema>> }>;
}

/** What `opencode serve` 2.2.5 publishes at `/openapi.json`. */
export function readOpenCodeOpenApi(): OpenApi {
  return JSON.parse(readFileSync(new URL('../../fixtures/v2.2.5/openapi.json', import.meta.url), 'utf8')) as OpenApi;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const join = (path: string, key: string) => (path ? `${path}.${key}` : key);

// ------------------------------------------------------------------------------------------------
//                Positions
// ------------------------------------------------------------------------------------------------

/** One enum, const or discriminator, by its pointer below `#/components/schemas/`, and the values it allows. */
export interface SchemaPosition {
  readonly pointer: string;
  readonly values: readonly unknown[];
}

function tagsOf(schema: Readonly<Record<string, unknown>>): readonly unknown[] | undefined {
  if (Array.isArray(schema.enum)) return schema.enum;
  if ('const' in schema) return [schema.const];
  return undefined;
}

function positionsIn(value: unknown, pointer: string, into: SchemaPosition[]): SchemaPosition[] {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => positionsIn(entry, `${pointer}/${index}`, into));
    return into;
  }
  const schema = record(value);
  if (!schema) return into;
  const tags = tagsOf(schema);
  if (tags) into.push({ pointer, values: tags });
  const discriminator = record(schema.discriminator);
  if (discriminator) into.push({ pointer: `${pointer}/discriminator`, values: Object.keys(record(discriminator.mapping) ?? {}) });
  for (const [key, entry] of Object.entries(schema)) if (key !== 'enum' && key !== 'const' && key !== 'discriminator') positionsIn(entry, `${pointer}/${key}`, into);
  return into;
}

/**
 * Every enum, const and discriminator object in what OpenCode sends: the component schemas, by name, and the schemas
 * written inline in an answer, by `<METHOD> <route> <status>` (an event stream's by its media type too). A `$ref` is the
 * component's position, counted once.
 */
export function openApiPositions(doc: OpenApi): readonly SchemaPosition[] {
  const positions: SchemaPosition[] = [];
  for (const [name, schema] of Object.entries(doc.components.schemas)) positionsIn(schema, name, positions);
  for (const [route, operations] of Object.entries(doc.paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      for (const [status, response] of Object.entries(operation.responses ?? {})) {
        for (const [media, content] of Object.entries(response.content ?? {})) {
          const prefix = `${method.toUpperCase()} ${route} ${status}`;
          positionsIn(media === 'application/json' ? content.schema : content, media === 'application/json' ? prefix : `${prefix} ${media}`, positions);
        }
      }
    }
  }
  return positions;
}

/** The enums of the query and path parameters the provider writes: outbound, so no case changes them. */
export function openApiParameterPositions(doc: OpenApi): readonly SchemaPosition[] {
  return Object.entries(doc.paths).flatMap(([route, operations]) => Object.entries(operations).flatMap(([method, operation]) =>
    (operation.parameters ?? []).flatMap((parameter, index) => positionsIn(parameter.schema, `${method.toUpperCase()} ${route} parameters/${index}`, []))));
}

// ------------------------------------------------------------------------------------------------
//                Validation
// ------------------------------------------------------------------------------------------------

function resolved(doc: OpenApi, schema: Schema, pointer: string): readonly [Readonly<Record<string, unknown>>, string] {
  let current: Readonly<Record<string, unknown>> = schema;
  let at = pointer;
  for (let hops = 0; typeof current.$ref === 'string' && hops < 32; hops += 1) {
    at = current.$ref.replace('#/components/schemas/', '');
    current = doc.components.schemas[at] ?? {};
  }
  return [current, at];
}

const TYPES: Readonly<Record<string, (value: unknown) => boolean>> = {
  object: (value) => record(value) !== undefined, array: Array.isArray, string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number', integer: Number.isInteger, boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
};

/** The subset of JSON Schema OpenCode's document uses: types, enums, objects (pattern properties too), arrays (prefix items too) and unions. */
export function validates(doc: OpenApi, input: Schema, value: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  const [schema] = resolved(doc, input, '');
  const types = [schema.type].flat().filter((type): type is string => typeof type === 'string');
  if (types.length && !types.some((type) => TYPES[type]?.(value))) return false;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if ('const' in schema && schema.const !== value) return false;
  for (const key of ['anyOf', 'oneOf'] as const) {
    const branches = schema[key];
    if (Array.isArray(branches) && !branches.some((branch) => validates(doc, branch as Schema, value, depth + 1))) return false;
  }
  if (Array.isArray(schema.allOf) && !schema.allOf.every((branch) => validates(doc, branch as Schema, value, depth + 1))) return false;
  const object = record(value);
  if (object) {
    const properties = record(schema.properties) ?? {};
    if (Array.isArray(schema.required) && !schema.required.every((key) => typeof key === 'string' && key in object)) return false;
    for (const [key, entry] of Object.entries(object)) {
      const patterned = patternedProperty(schema, key);
      const property = record(properties[key]) ?? patterned?.[1] ?? record(schema.additionalProperties);
      if (property ? !validates(doc, property, entry, depth + 1) : schema.additionalProperties === false && schema.properties !== undefined) return false;
    }
  }
  return !Array.isArray(value) || value.every((entry, index) => {
    const item = itemSchema(schema, index);
    return !item || validates(doc, item[1], entry, depth + 1);
  });
}

/** The `patternProperties` entry a key matches, by its pattern. */
function patternedProperty(schema: Readonly<Record<string, unknown>>, key: string): readonly [string, Schema] | undefined {
  const match = Object.entries(record(schema.patternProperties) ?? {}).find(([pattern]) => new RegExp(pattern, 'u').test(key));
  const property = record(match?.[1]);
  return match && property ? [match[0], property] : undefined;
}

/** The schema of an array's entry at `index`: its `prefixItems` entry, else `items`, with the pointer segment naming it. */
function itemSchema(schema: Readonly<Record<string, unknown>>, index: number): readonly [string, Schema] | undefined {
  const prefix = Array.isArray(schema.prefixItems) ? record(schema.prefixItems[index]) : undefined;
  if (prefix) return [`prefixItems/${index}`, prefix];
  const items = record(schema.items);
  return items ? ['items', items] : undefined;
}

// ------------------------------------------------------------------------------------------------
//                Meetings
// ------------------------------------------------------------------------------------------------

/** A value present at `path` (`data[].mode`) that one of the document's positions governs. */
export interface SchemaMeeting {
  readonly pointer: string;
  readonly path: string;
}

/**
 * Walks `value` along `schema`, through every `$ref`, every union branch it satisfies, properties, pattern and additional
 * properties, prefix items and items, and reports each position a present value meets.
 */
export function schemaMeetings(doc: OpenApi, schema: Schema, pointer: string, value: unknown, path = '',
  into: SchemaMeeting[] = [], depth = 0): SchemaMeeting[] {
  if (depth > 64 || value === undefined) return into;
  const [node, at] = resolved(doc, schema, pointer);
  if (tagsOf(node)) into.push({ pointer: at, path });
  const discriminator = record(node.discriminator);
  const object = record(value);
  if (object && typeof discriminator?.propertyName === 'string' && discriminator.propertyName in object) {
    into.push({ pointer: `${at}/discriminator`, path: join(path, discriminator.propertyName) });
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = node[key];
    if (!Array.isArray(branches)) continue;
    branches.forEach((branch, index) => {
      if (key === 'allOf' || validates(doc, branch as Schema, value)) schemaMeetings(doc, branch as Schema, `${at}/${key}/${index}`, value, path, into, depth + 1);
    });
  }
  if (object) {
    const properties = record(node.properties) ?? {};
    for (const [key, entry] of Object.entries(object)) {
      const named = record(properties[key]);
      const patterned = named ? undefined : patternedProperty(node, key);
      const property = named ?? patterned?.[1] ?? record(node.additionalProperties);
      const segment = named ? `properties/${key}` : patterned ? `patternProperties/${patterned[0]}` : 'additionalProperties';
      if (property) schemaMeetings(doc, property, `${at}/${segment}`, entry, join(path, key), into, depth + 1);
    }
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      const item = itemSchema(node, index);
      if (item) schemaMeetings(doc, item[1], `${at}/${item[0]}`, entry, `${path}[]`, into, depth + 1);
    });
  }
  return into;
}

/** Component schemas that close an object's shape: an object listing its properties with none other allowed, or a union of those. */
function closedComponents(doc: OpenApi): readonly Readonly<{ name: string; keys: ReadonlySet<string> }>[] {
  const keysOf = (schema: Schema): Set<string> | undefined => {
    const [node] = resolved(doc, schema, '');
    if (node.type === 'object' && node.additionalProperties === false && Array.isArray(node.required) && node.required.length > 0) {
      return new Set(Object.keys(record(node.properties) ?? {}));
    }
    const branches = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : undefined;
    const sets = branches?.map((branch) => keysOf(branch as Schema));
    return sets?.length && sets.every(Boolean) ? new Set(sets.flatMap((set) => [...set!])) : undefined;
  };
  return Object.entries(doc.components.schemas).flatMap(([name, schema]) => {
    const keys = keysOf(schema);
    return keys ? [{ name, keys }] : [];
  });
}

/** For an object with no schema of its own in the document (an event's data, say), the closed component schemas it satisfies. */
export function createComponentMatcher(doc: OpenApi): (value: unknown) => readonly string[] {
  const candidates = closedComponents(doc);
  return (value) => {
    const object = record(value);
    if (!object) return [];
    const keys = Object.keys(object);
    return candidates.filter((candidate) => keys.every((key) => candidate.keys.has(key))
      && validates(doc, { $ref: `#/components/schemas/${candidate.name}` }, object)).map((candidate) => candidate.name);
  };
}
