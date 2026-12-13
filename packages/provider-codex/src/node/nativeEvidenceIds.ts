import { CODEX_NATIVE_EVIDENCE_IDS, CODEX_NATIVE_ITEM_IDS } from './nativeEvidenceIds.generated.js';
import { codexMcpChoices } from './nativeMcpChoices.js';
import { codexRecord } from './protocol.js';
import { markCodexProtocolFieldNames, markCodexProtocolFields } from './publicationFields.js';

type Identifier = 'required' | 'optional' | 'discriminator' | 'schema_data';

const SCHEMA_MAPS = new Set(['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas']);
const SCHEMA_CHILDREN = new Set(['items', 'prefixItems', 'additionalItems', 'additionalProperties', 'contains', 'propertyNames',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'unevaluatedItems', 'unevaluatedProperties']);
const SCHEMA_WORDING = new Set(['title', 'description', 'enumNames']);
function schemaStructure(key: string, value: unknown): boolean {
  if (key === 'const') return true;
  if (key === 'enum') return Array.isArray(value);
  if (key === 'format') return typeof value === 'string';
  if (key === 'type' && typeof value === 'string') return true;
  return (key === 'required' || key === 'type') && Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isOfferedDefault(schema: Record<string, unknown>, value: unknown): boolean {
  const choices = codexMcpChoices(codexRecord(schema));
  if (choices.length === 0) return false;
  const offered = (entry: unknown) => choices.some(({ value }) => value === entry);
  return schema.type === 'array' ? Array.isArray(value) && value.every(offered) : offered(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function identifierScalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'number';
}

function identifierValue(value: unknown): boolean {
  return value === null || identifierScalar(value) || (Array.isArray(value) && value.every(identifierScalar));
}

const methodPaths = new Map(Object.entries(CODEX_NATIVE_EVIDENCE_IDS).map(([method, paths]) =>
  [method, paths.map((path) => path.split('/'))]));
const itemPaths = CODEX_NATIVE_ITEM_IDS.map((path) => path.split('/'));

/** Positions declared by the app-server schema. Untyped tool arguments and result JSON have no paths. */
class EvidenceIdentifiers {
  readonly fields = new Map<object, Map<string, Identifier>>();
  readonly keys = new Map<object, Set<string>>();
  readonly threadMaps = new Set<object>();

  #add(owner: object, field: string, kind: Identifier): void {
    const fields = this.fields.get(owner) ?? new Map<string, Identifier>();
    if (fields.get(field) !== 'required') fields.set(field, kind);
    this.fields.set(owner, fields);
  }

  #addKey(owner: object, key: string): void {
    const keys = this.keys.get(owner) ?? new Set<string>();
    keys.add(key);
    this.keys.set(owner, keys);
  }

  /** Walk schema-valued keywords. Arbitrary property names belong to the surrounding schema map. */
  schema(value: unknown, location: 'form' | 'field' | 'subschema' = 'subschema'): void {
    if (Array.isArray(value)) {
      value.forEach((entry) => this.schema(entry));
      return;
    }
    if (!record(value)) return;
    for (const [key, entry] of Object.entries(value)) {
      this.#addKey(value, key);
      if (SCHEMA_MAPS.has(key) && record(entry)) {
        for (const [name, child] of Object.entries(entry)) {
          if (key === 'properties' || key === 'dependentSchemas') this.#addKey(entry, name);
          this.schema(child, location === 'form' && key === 'properties' ? 'field' : 'subschema');
        }
      } else if (SCHEMA_CHILDREN.has(key)) {
        this.schema(entry);
      } else if (!SCHEMA_WORDING.has(key)) {
        const structural = schemaStructure(key, entry) || key === 'default' && location === 'field' && isOfferedDefault(value, entry);
        this.#add(value, key, structural ? 'required' : 'schema_data');
      }
    }
  }

  visit(value: unknown, path: readonly string[], index = 0, item?: Readonly<{ value: unknown; type: string }>): void {
    const segment = path[index];
    if (segment === undefined) return;
    if (segment === '*') {
      if (Array.isArray(value)) {
        for (const entry of value) this.visit(entry, path, index + 1, item);
      }
      return;
    }
    if (segment === '@threadId') {
      if (record(value)) this.threadMaps.add(value);
      // After bounding, collaboration map keys are represented as row values in evidence.
      if (Array.isArray(value)) {
        for (const entry of value) {
          if (record(entry) && typeof entry.threadId === 'string') this.#add(entry, 'threadId', 'required');
        }
      }
      return;
    }
    if (segment === '@state') {
      const states = Array.isArray(value) ? value.map((row) => record(row) ? row.state : undefined)
        : record(value) ? Object.values(value) : [];
      for (const state of states) this.visit(state, path, index + 1, item);
      return;
    }
    if (!record(value)) return;
    if (segment.startsWith('=')) {
      const separator = segment.indexOf(':');
      const tag = segment.slice(1, separator);
      const actual = item?.value === value && tag === 'type' ? item.type : value[tag];
      if (actual === segment.slice(separator + 1)) {
        if (value[tag] === actual) this.#add(value, tag, 'discriminator');
        this.visit(value, path, index + 1, item);
      }
      return;
    }
    const optional = segment.startsWith('?');
    const field = optional ? segment.slice(1) : segment;
    if (!Object.hasOwn(value, field)) return;
    if (index + 1 === path.length) {
      if (identifierValue(value[field])) this.#add(value, field, optional ? 'optional' : 'required');
      return;
    }
    this.#addKey(value, field);
    this.visit(value[field], path, index + 1, item);
  }
}

export type CodexEvidenceProjection = Readonly<{ itemType?: string; flattenedItem?: boolean }>;

export function codexSourceIdentifiers(method: string, value: unknown, projection?: CodexEvidenceProjection): EvidenceIdentifiers {
  const identifiers = new EvidenceIdentifiers();
  const item = projection?.itemType !== undefined && record(value) ? { value: value.item, type: projection.itemType } : undefined;
  // Unknown requests can still carry the JSON-RPC envelope ID supplied by the request mapper.
  for (const path of methodPaths.get(method) ?? [['jsonRpcId']]) {
    // An item snapshot's delta evidence projects the declared item.id alongside the thread and turn IDs.
    const projected = projection?.flattenedItem && path.length === 2 && path[0] === 'item' && path[1] === 'id'
      ? ['itemId'] : path;
    identifiers.visit(value, projected, 0, item);
  }
  if (method === 'mcpServer/elicitation/request' && record(value)) {
    identifiers.schema(value.requestedSchema, value.mode === 'url' ? 'subschema' : 'form');
  }
  return identifiers;
}

export function codexItemIdentifiers(value: unknown, type: string): EvidenceIdentifiers {
  const identifiers = new EvidenceIdentifiers();
  for (const path of itemPaths) identifiers.visit(value, path, 0, { value, type });
  return identifiers;
}

/** Bounded evidence is parsed into fresh objects. Mark its typed identifiers before the publication backstop. */
export function markCodexEvidenceIdentities(method: string, value: unknown, projection?: CodexEvidenceProjection): void {
  const identifiers = codexSourceIdentifiers(method, value, projection);
  for (const [owner, keys] of identifiers.keys) markCodexProtocolFieldNames(owner, keys);
  for (const [owner, fields] of identifiers.fields) {
    markCodexProtocolFields(owner, [...fields].flatMap(([field, kind]) => kind === 'schema_data' ? [] : [field]));
  }
}

/** Correlation tuples project native question IDs and their local field IDs into request context. */
export function markCodexRequestContextIds(value: unknown): void {
  if (!record(value)) return;
  markCodexProtocolFields(value, ['requiredFieldIds', 'freeformFieldIds']);
  for (const [rows, fieldIndex] of [[value.questionFields, '1'], [value.fieldResponseIds, '0']] as const) {
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (Array.isArray(row)) markCodexProtocolFields(row, [fieldIndex]);
      }
    }
  }
}
