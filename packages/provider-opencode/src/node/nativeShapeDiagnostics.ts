// ------------------------------------------------------------------------------------------------
//                nativeShapeDiagnostics.ts - Content-free diagnostics from OpenCode's documented and recorded shapes
// ------------------------------------------------------------------------------------------------

import { readFileSync, readdirSync } from 'node:fs';

import { reasonDiagnostic, type OpenCodeFailureReporter } from './diagnostics.js';
import { OPENCODE_MODEL_INPUT, OPENCODE_QUOTA_STATUS } from './tolerance.js';

type ObjectValue = Readonly<Record<string, unknown>>;
type Schema = Readonly<{
  type?: string;
  $ref?: string;
  enum?: readonly unknown[];
  const?: unknown;
  properties?: Readonly<Record<string, Schema>>;
  patternProperties?: Readonly<Record<string, Schema>>;
  additionalProperties?: boolean | Schema;
  items?: Schema;
  prefixItems?: readonly Schema[];
  anyOf?: readonly Schema[];
  oneOf?: readonly Schema[];
  allOf?: readonly Schema[];
}>;
type Response = Readonly<{ content?: Readonly<Record<string, Readonly<{ schema?: Schema }>>> }>;
type Operation = Readonly<{ responses?: Readonly<Record<string, Response>> }>;
interface Document {
  readonly components: Readonly<{ schemas: Readonly<Record<string, Schema>> }>;
  readonly paths: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
}

const record = (value: unknown): ObjectValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : undefined;
const FIXTURES = new URL('../../fixtures/v2.2.5/', import.meta.url);
const parse = (name: string): unknown => JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8'));
const join = (path: string, name: string) => path ? `${path}.${name}` : name;
const tagValues = (schema: Schema) => Object.hasOwn(schema, 'const') ? [schema.const] : schema.enum;
const HTTP_ROUTES = /^(?:[A-Za-z0-9_./-]|\{\w+\})+$/u;
let document: Document | undefined;
const openApi = () => document ??= parse('openapi.json') as Document;

let routes: readonly Readonly<{ route: RegExp; methods: Readonly<Record<string, Operation>> }>[] | undefined;
function responsesFor(method: string, path: string): Operation['responses'] {
  const doc = openApi();
  const exact = doc.paths[path];
  routes ??= Object.entries(doc.paths).flatMap(([name, methods]) => name.includes('{') && HTTP_ROUTES.test(name)
    ? [{ route: new RegExp(`^${name.replaceAll('.', '\\.').replace(/\{\w+\}/gu, '[^/]+')}$`, 'u'), methods }] : []);
  const matching = exact ?? routes.find(({ route }) => route.test(path))?.methods;
  return matching?.[method.toLowerCase()]?.responses;
}

function dereference(schema: Schema): Schema {
  const name = schema.$ref?.split('/').at(-1);
  const resolved = name === undefined ? undefined : openApi().components.schemas[name];
  return resolved === undefined ? schema : dereference(resolved);
}

/** Select a documented union by its tags when possible, keeping all compatible shapes for an unknown tag. */
function matchingBranches(branches: readonly Schema[], object: ObjectValue | undefined): readonly Schema[] {
  if (!object) return branches;
  const objects = branches.map(dereference).filter((branch) => branch.type === 'object' || branch.properties !== undefined);
  const choices = objects.filter((branch) => Object.entries(branch.properties ?? {}).every(([key, property]) => {
    const values = tagValues(dereference(property));
    return values === undefined || !Object.hasOwn(object, key) || values.includes(object[key]);
  }));
  return choices.length ? choices : objects.length ? objects : branches;
}

function shapes(schema: Schema, object: ObjectValue | undefined): readonly Schema[] {
  const resolved = dereference(schema);
  return [...(resolved.properties || resolved.type || tagValues(resolved) ? [resolved] : []),
    ...matchingBranches(resolved.anyOf ?? resolved.oneOf ?? [], object).flatMap((branch) => shapes(branch, object)),
    ...(resolved.allOf ?? []).flatMap((branch) => shapes(branch, object))];
}

type Report = (kind: 'field' | 'value', path: string) => void;

function inspectAnswer(value: unknown, schemas: readonly Schema[], report: Report, path = '', depth = 0): void {
  if (depth > 32 || schemas.length === 0) return;
  const object = record(value);
  const variants = schemas.flatMap((schema) => shapes(schema, object));
  if (typeof value === 'string') {
    const possible = variants.filter(({ type }) => type === undefined || type === 'string');
    if (possible.length && possible.every((choice) => {
      const tags = tagValues(choice);
      return tags !== undefined && !tags.includes(value);
    })) report('value', path);
  }
  if (Array.isArray(value)) {
    value.forEach((entry: unknown, index) => inspectAnswer(entry, variants.flatMap(({ prefixItems, items }) => {
      const child = prefixItems?.[index] ?? items;
      return child === undefined ? [] : [child];
    }), report, `${path}[]`, depth + 1));
  }
  if (!object) return;
  const objects = variants.filter(({ properties, type }) => properties !== undefined || type === 'object');
  for (const [key, entry] of Object.entries(object)) {
    const named = objects.flatMap(({ properties }) => properties && Object.hasOwn(properties, key) ? [properties[key]!] : []);
    if (named.length) {
      inspectAnswer(entry, named, report, join(path, key), depth + 1);
    } else if (objects.length && objects.every(({ additionalProperties, patternProperties }) =>
      additionalProperties === false && !Object.keys(patternProperties ?? {}).some((pattern) => new RegExp(pattern, 'u').test(key)))) {
      report('field', path);
    }
  }
}

/**
 * The SSE OpenAPI schema describes the wire wrapper, with the event itself encoded as JSON. The recordings supply the
 * JSON envelope's fields. Data with more than one recorded shape admits the known fields of all its shapes.
 */
type EventMembers = ReadonlyMap<string, ReadonlySet<string>>;
let recorded: ReadonlyMap<string, EventMembers> | undefined;
function eventMembers(): ReadonlyMap<string, EventMembers> {
  if (recorded) return recorded;
  const types = new Map<string, Map<string, Set<string>>>();
  const envelope = new Set(['id', 'created', 'type', 'location', 'data']);
  const location = new Set(['directory', 'project']);
  function observe(type: string, value: unknown, path = '') {
    if (Array.isArray(value)) {
      value.forEach((entry: unknown) => observe(type, entry, `${path}[]`));
      return;
    }
    const object = record(value);
    if (!object) return;
    const paths = types.get(type) ?? new Map<string, Set<string>>();
    types.set(type, paths);
    const keys = paths.get(path) ?? new Set<string>();
    paths.set(path, keys);
    for (const [key, entry] of Object.entries(object)) {
      keys.add(key);
      observe(type, entry, join(path, key));
    }
  }
  for (const name of readdirSync(FIXTURES).filter((entry) => entry.endsWith('.json') && entry !== 'openapi.json')) {
    const events = record(parse(name))?.events;
    if (!Array.isArray(events)) continue;
    for (const entry of events) {
      const event = record(record(entry)?.event);
      if (typeof event?.type === 'string') {
        Object.keys(event).forEach((key) => envelope.add(key));
        Object.keys(record(event.location) ?? {}).forEach((key) => location.add(key));
        observe(event.type, event.data, 'data');
      }
    }
  }
  // OpenCode reported todo priorities before 2.2.5. They still have a native reading.
  types.get('session.tool.success')?.get('data.metadata.todos[]')?.add('priority');
  types.set('server.connected', new Map());
  for (const paths of types.values()) {
    paths.set('', envelope);
    paths.set('location', location);
  }
  return recorded = types;
}

interface OpenCodeNativeShapeDiagnostics {
  readonly event: (type: string, envelope: ObjectValue) => void;
  readonly answer: (operation: string, method: string, path: string, status: number, value: unknown) => void;
  readonly goUsage: (value: unknown) => void;
}

/** The hosted Go endpoint has no OpenAPI document; its readings share the provider's window vocabulary. */
const GO_WINDOW = { type: 'object', additionalProperties: false, properties: { status: {}, percent: {}, resetsAt: {} } } satisfies Schema;
const GO_USAGE = { type: 'object', additionalProperties: false, properties: {
  usage: { type: 'object', additionalProperties: false, properties: { rolling: GO_WINDOW, weekly: GO_WINDOW, monthly: GO_WINDOW } },
} } satisfies Schema;

const observers = new WeakMap<OpenCodeFailureReporter, OpenCodeNativeShapeDiagnostics>();
const silent: OpenCodeNativeShapeDiagnostics = { event() {}, answer() {}, goUsage() {} };

function createDiagnostics(failures: OpenCodeFailureReporter): OpenCodeNativeShapeDiagnostics {
  const seen = new Set<string>();
  function report(kind: 'field' | 'value', subject: string, path: string) {
    const valuePath = `${subject}:${path || '<root>'}`;
    const reasonCode = kind === 'field' ? 'opencode_field_unrecognized' : 'opencode_value_unrecognized';
    const key = `${reasonCode}:${valuePath}`;
    if (seen.has(key)) return;
    seen.add(key);
    failures.report({ reasonCode, diagnostics: async () => ({ ...reasonDiagnostic(reasonCode), valuePath }) });
  }

  return {
    event(type: string, envelope: ObjectValue) {
      const paths = eventMembers().get(type);
      if (!paths) return;
      const inspect = (value: unknown, path = '') => {
        if (Array.isArray(value)) {
          value.forEach((entry: unknown) => inspect(entry, `${path}[]`));
          return;
        }
        const object = record(value);
        const keys = paths.get(path);
        if (!object || !keys) return;
        // Native tool inputs, arbitrary plugin metadata and messages' own JSON are open dictionaries.
        if (!/\.(?:input|metadata|answer)$/u.test(path) && Object.keys(object).some((key) => !keys.has(key))) report('field', type, path);
        for (const [key, entry] of Object.entries(object)) if (keys.has(key)) inspect(entry, join(path, key));
      };
      inspect(envelope);
    },
    answer(operation: string, method: string, path: string, status: number, value: unknown) {
      const responses = responsesFor(method, path);
      if (responses && !Object.hasOwn(responses, status)) report('value', operation, 'httpStatus');
      const schema = responses?.[status]?.content?.['application/json']?.schema;
      if (schema) inspectAnswer(value, [schema], (kind, where) => report(kind, operation, where));
      if (path === '/api/model' || path === '/api/model/default') {
        const data = record(value)?.data;
        const models = Array.isArray(data) ? data as unknown[] : [data];
        const where = Array.isArray(data) ? 'data[].capabilities.input[]' : 'data.capabilities.input[]';
        for (const model of models) {
          const modalities = record(record(model)?.capabilities)?.input;
          if (Array.isArray(modalities) && modalities.some((entry: unknown) => typeof entry === 'string' && !OPENCODE_MODEL_INPUT.knows(entry))) {
            report('value', operation, where);
          }
        }
      }
    },
    goUsage(value: unknown) {
      inspectAnswer(value, [GO_USAGE], (kind, path) => report(kind, 'go.usage', path));
      const usage = record(record(value)?.usage);
      for (const key of Object.keys(GO_USAGE.properties.usage.properties)) {
        const status = record(usage?.[key])?.status;
        if (typeof status === 'string' && !OPENCODE_QUOTA_STATUS.knows(status)) report('value', 'go.usage', `usage.${key}.status`);
      }
    },
  };
}

export function openCodeNativeShapeDiagnostics(failures: OpenCodeFailureReporter): OpenCodeNativeShapeDiagnostics {
  if (!failures.enabled) return silent;
  let observer = observers.get(failures);
  if (!observer) {
    observer = createDiagnostics(failures);
    observers.set(failures, observer);
  }
  return observer;
}
