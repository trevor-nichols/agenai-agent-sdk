import assert from 'node:assert/strict';

import type { CodexAppServerInboundMessage } from '../../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES, readCodexRelease } from './codexReleases.js';

type Json = Readonly<Record<string, unknown>>;
type Schema = Readonly<{
  $ref?: string;
  enum?: readonly unknown[];
  oneOf?: readonly Schema[];
  anyOf?: readonly Schema[];
  allOf?: readonly Schema[];
  items?: Schema;
  properties?: Readonly<Record<string, Schema>>;
  additionalProperties?: Schema | boolean;
}>;
type Envelope = Readonly<{ oneOf: readonly Schema[]; definitions: Readonly<Record<string, Schema>> }>;
type Scalar = string | number;

export function record(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

type Declared = Readonly<{ variant: Schema; definitions: Envelope['definitions'] }>;

/** Each method's variant in every recorded release that declares it, so an identifier either release declares is one. */
const methods = new Map<unknown, Declared[]>();
for (const release of CODEX_RECORDED_RELEASES) {
  for (const { oneOf, definitions } of ['Notification', 'Request'].map((name) => readCodexRelease<Envelope>(release, `Server${name}.schema.json`))) {
    for (const variant of oneOf) {
      const method = variant.properties?.method?.enum?.[0];
      methods.set(method, [...methods.get(method) ?? [], { variant, definitions }]);
    }
  }
}

type ObserveIdentity = (owner: Json, field: string, value: unknown) => void;

function visitIdentifiers(input: unknown, shape: Schema, definitions: Envelope['definitions'], observe: ObserveIdentity, definition?: string): void {
  if (input === null || typeof input !== 'object') return;
  if (shape.$ref) {
    const name = shape.$ref.split('/').at(-1)!;
    visitIdentifiers(input, definitions[name]!, definitions, observe, name);
    return;
  }
  const value = record(input);
  const alternatives = shape.oneOf ?? shape.anyOf ?? [];
  const matching = alternatives.filter((part) => Object.entries(part.properties ?? {}).every(([name, child]) =>
    child.enum?.length !== 1 || child.enum[0] === value[name]));
  if (alternatives.length > 0 && matching.length === 0 && alternatives.every(({ properties }) => properties?.id) && typeof value.id === 'string') {
    observe(value, 'id', value.id);
  }
  for (const part of [...matching, ...shape.allOf ?? []]) visitIdentifiers(input, part, definitions, observe);
  if (shape.items && Array.isArray(input)) {
    for (const entry of input) visitIdentifiers(entry, shape.items, definitions, observe);
  }
  for (const [field, child] of Object.entries(shape.properties ?? {})) {
    if (definition === 'ToolRequestUserInputQuestion' && field === 'id') continue;
    const entry = value[field];
    const words = field.replace(/([a-z])([A-Z])/gu, '$1_$2').toLowerCase().split('_');
    if (['id', 'ids', 'sha', 'sha256', 'hash', 'digest'].includes(words.at(-1)!) || field === 'identityKey' || field === 'processHandle'
      || ['#/definitions/ThreadId', '#/definitions/RequestId'].includes(child.$ref ?? '')) {
      if (Object.hasOwn(value, field)) observe(value, field, entry);
    } else if (typeof child.additionalProperties === 'object' && child.additionalProperties.$ref === '#/definitions/CollabAgentState') {
      if (Array.isArray(entry)) {
        for (const row of entry) observe(record(row), 'threadId', record(row).threadId);
      } else {
        for (const [threadId] of Object.entries(record(entry))) observe(record(entry), threadId, threadId);
      }
    } else {
      visitIdentifiers(entry, child, definitions, observe);
    }
  }
}

export function wireIds(messages: readonly CodexAppServerInboundMessage[]): Set<Scalar> {
  const ids = new Set<Scalar>();
  for (const message of messages) {
    if (!('method' in message)) continue;
    const declared = methods.get(message.method);
    assert.ok(declared, `Typed message: ${message.method}`);
    for (const { variant, definitions } of declared) {
      visitIdentifiers(message, variant, definitions, (_owner, _field, value) => {
        for (const id of Array.isArray(value) ? value : [value]) {
          if (typeof id === 'string' || typeof id === 'number') ids.add(id);
        }
      });
    }
  }
  return ids;
}

export interface EvidenceIdentities {
  readonly fields: WeakMap<object, Set<string>>;
  readonly propertyNames: WeakMap<object, Set<string>>;
}

function offeredValues(property: Json): Set<string> {
  const items = record(property.items);
  for (const [collection, titled] of [[property.oneOf, true], [items.anyOf, true], [property.enum, false], [items.enum, false]] as const) {
    if (!Array.isArray(collection)) continue;
    const options = new Set<string>();
    for (const option of collection) {
      const value = titled ? record(option).const : option;
      if (typeof value === 'string') options.add(value);
    }
    return options;
  }
  return new Set();
}

/** Defaults are protocol values only if the application can choose them in this form. */
function indexMcpFormSchema(input: unknown, identities: EvidenceIdentities, field: ObserveIdentity, isForm: boolean): void {
  const root = record(input);
  const properties = Object.values(record(root.properties));
  const walk = (input: unknown): void => {
    if (Array.isArray(input)) {
      input.forEach(walk);
      return;
    }
    const value = record(input);
    for (const [name, child] of Object.entries(value)) {
      if (name === 'const' || name === 'enum' && Array.isArray(child)
        || (name === 'format' || name === 'type') && typeof child === 'string'
        || (name === 'type' || name === 'required') && Array.isArray(child) && child.every((item) => typeof item === 'string')) {
        field(value, name, child);
      }
      if (['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas'].includes(name)) {
        const map = record(child);
        if (name === 'properties' || name === 'dependentSchemas') identities.propertyNames.set(map, new Set(Object.keys(map)));
        Object.values(map).forEach(walk);
      } else if (['items', 'prefixItems', 'additionalItems', 'additionalProperties', 'contains', 'propertyNames',
        'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'unevaluatedItems', 'unevaluatedProperties'].includes(name)) {
        walk(child);
      }
    }
    if (!isForm || !properties.includes(value) || !Object.hasOwn(value, 'default')) return;
    const choices = offeredValues(value);
    const initial = value.default;
    const valid = (entry: unknown): boolean => typeof entry === 'string' && choices.has(entry);
    if (choices.size && (value.type === 'array' ? Array.isArray(initial) && initial.every(valid) : valid(initial))) {
      field(value, 'default', initial);
    }
  };
  walk(root);
}

/** Index published source evidence independently of the runtime's generated paths. */
export function indexEvidenceIdentifiers(output: Json, identities: EvidenceIdentities): void {
  const { source, category, data } = record(output.evidence);
  if (category !== 'provider_event' && category !== 'provider_request') return;
  const declared = methods.get(source) ?? [];
  const recordField: ObserveIdentity = (owner, field) => {
    const fields = identities.fields.get(owner) ?? new Set<string>();
    fields.add(field);
    identities.fields.set(owner, fields);
  };
  for (const { variant, definitions } of declared) {
    if (variant.properties?.params) visitIdentifiers(data, variant.properties.params, definitions, recordField);
  }
  const params = record(data);
  if (source === 'mcpServer/elicitation/request') indexMcpFormSchema(params.requestedSchema, identities, recordField, params.mode !== 'url');
  if (declared.length === 0 || declared.some(({ variant }) => variant.properties?.id)) recordField(params, 'jsonRpcId', params.jsonRpcId);
  if (record(output.event).type === 'content.delta' && (source === 'item/started' || source === 'item/completed')) {
    recordField(params, 'itemId', params.itemId);
  }
}
