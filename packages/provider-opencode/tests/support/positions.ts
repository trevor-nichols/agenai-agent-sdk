// ------------------------------------------------------------------------------------------------
//                positions.ts - Where OpenCode's inbound traffic holds a classification, found mechanically (D36) - Node test support
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

import { openCodeRecordingPath } from '../../src/testing/index.js';
import { EVENT_SOURCES, type EventSource } from './eventSources.js';
import { createComponentMatcher, openApiPositions, readOpenCodeOpenApi, schemaMeetings, type OpenApi, type Schema } from './schema.js';

/** Field names whose values act as tags in OpenCode's traffic, besides every value an OpenAPI enum governs. */
export const TAG_FIELDS: ReadonlySet<string> = new Set(['type', 'kind', 'variant', 'status', 'mode', 'reason', 'method', 'activation', 'role',
  'delivery', 'phase', 'finish', 'effect', 'format', 'transport', 'reply', 'decision', 'outcome', 'trigger', 'priority', 'scope', 'state', 'op', '_tag']);

/** One place in OpenCode's traffic that holds a classification: an event type's data path, or a route's answer path. */
export interface TrafficPosition {
  /** `<event type>:<path>`, or `<METHOD> <route> <status>:<path>`. */
  readonly key: string;
  readonly path: string;
  /** Where the position was found: an OpenAPI enum or discriminator a value met, a tag-named field, or both. */
  readonly sources: ReadonlySet<'openapi' | 'tag'>;
  /** The OpenAPI positions met there. */
  readonly pointers: ReadonlySet<string>;
  /** Event recordings or HTTP drives whose traffic holds it. */
  readonly holders: ReadonlySet<string>;
}

type Json = Readonly<Record<string, unknown>>;
const record = (value: unknown): Json | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const join = (path: string, key: string) => (path ? `${path}.${key}` : key);

class Positions {
  readonly byKey = new Map<string, { key: string; path: string; sources: Set<'openapi' | 'tag'>; pointers: Set<string>; holders: Set<string> }>();

  add(prefix: string, path: string, holder: string, source: 'openapi' | 'tag', pointer?: string): void {
    const key = `${prefix}:${path}`;
    const entry = this.byKey.get(key) ?? { key, path, sources: new Set(), pointers: new Set(), holders: new Set() };
    entry.sources.add(source);
    if (pointer) entry.pointers.add(pointer);
    entry.holders.add(holder);
    this.byKey.set(key, entry);
  }

  /** Every tag-named field holding text, and every object nested in `value` with its path. */
  tags(prefix: string, value: unknown, holder: string, path = '', objects?: (object: Json, path: string) => void): void {
    if (Array.isArray(value)) return value.forEach((entry) => this.tags(prefix, entry, holder, `${path}[]`, objects));
    const object = record(value);
    if (!object) return;
    objects?.(object, path);
    for (const [key, entry] of Object.entries(object)) {
      if (TAG_FIELDS.has(key) && typeof entry === 'string') this.add(prefix, join(path, key), holder, 'tag');
      this.tags(prefix, entry, holder, join(path, key), objects);
    }
  }

  list(): readonly TrafficPosition[] {
    return [...this.byKey.values()].sort((left, right) => left.key.localeCompare(right.key));
  }
}

// ------------------------------------------------------------------------------------------------
//                Events
// ------------------------------------------------------------------------------------------------

/**
 * OpenCode's document describes an event's data only as JSON text, so each recorded event object is matched against the
 * closed component schemas it satisfies (a `permission.asked` is a `Permission.Request`); the event type is the stream's own
 * discriminator, covered by the unknown-kind cases.
 */
export function eventPositions(doc: OpenApi = readOpenCodeOpenApi(), sources: readonly EventSource[] = EVENT_SOURCES): readonly TrafficPosition[] {
  const positions = new Positions();
  const matcher = createComponentMatcher(doc);
  for (const { name, events } of sources) {
    for (const { event } of events) {
      positions.tags(event.type, event.data, name, '', (object, path) => {
        for (const component of matcher(object)) {
          for (const meeting of schemaMeetings(doc, { $ref: `#/components/schemas/${component}` }, component, object, path)) {
            positions.add(event.type, meeting.path, name, 'openapi', meeting.pointer);
          }
        }
      });
    }
  }
  return positions.list();
}

// ------------------------------------------------------------------------------------------------
//                HTTP Answers
// ------------------------------------------------------------------------------------------------

/** One answer the provider received: the route it asked, the status and the parsed JSON body. */
export interface ObservedAnswer {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly body: unknown;
}

/** The document's route for a concrete path; a literal segment wins over a parameter. */
export function openApiRoute(doc: OpenApi, path: string): string | undefined {
  const routes = Object.keys(doc.paths).sort((left, right) => (left.match(/[{*]/gu)?.length ?? 0) - (right.match(/[{*]/gu)?.length ?? 0));
  return routes.find((route) => new RegExp(`^${route.replace(/[.+?^$()|[\]\\]/gu, '\\$&').replace(/\{[^}]+\}/gu, '[^/]+')
    .replace(/\*/gu, '.*')}$`, 'u').test(path));
}

function answerSchema(doc: OpenApi, route: string | undefined, method: string, status: number): Schema | undefined {
  const responses = route ? doc.paths[route]?.[method.toLowerCase()]?.responses : undefined;
  return (responses?.[String(status)] ?? responses?.default)?.content?.['application/json']?.schema;
}

/** The recorded login exchanges in `authentication.json`, as answers. */
export function recordedAuthenticationAnswers(): readonly ObservedAnswer[] {
  const recorded = JSON.parse(readFileSync(openCodeRecordingPath('authentication'), 'utf8')) as { exchanges: readonly Json[] };
  return recorded.exchanges.map((exchange) => {
    const request = record(exchange.request) ?? {};
    const response = record(exchange.response) ?? {};
    return { method: String(request.method), path: String(request.path), status: Number(response.status), body: response.body };
  });
}

/** `<METHOD> <route> <status>`: the document's route when it has one, else the concrete path (an external API's). */
export function answerPrefix(doc: OpenApi, answer: Pick<ObservedAnswer, 'method' | 'path' | 'status'>): string {
  return `${answer.method} ${openApiRoute(doc, answer.path) ?? answer.path} ${answer.status}`;
}

/**
 * OpenCode's own document, which the provider reads only for the routes it lists (its `paths` keys and their methods):
 * no value in it is a classification of traffic, and its JSON Schema `type` keywords would read as thousands of tags.
 */
const DOCUMENT = '/openapi.json';

/** Positions in every answer each holder (an HTTP drive, or the authentication recording) received. */
export function answerPositions(answers: ReadonlyMap<string, readonly ObservedAnswer[]>, doc: OpenApi = readOpenCodeOpenApi()): readonly TrafficPosition[] {
  const positions = new Positions();
  for (const [holder, list] of answers) {
    for (const answer of list) {
      if (answer.body === undefined || answer.body === null || (answer.path === DOCUMENT && answer.status < 400)) continue;
      const prefix = answerPrefix(doc, answer);
      const schema = answerSchema(doc, openApiRoute(doc, answer.path), answer.method, answer.status);
      if (schema) for (const meeting of schemaMeetings(doc, schema, prefix, answer.body)) positions.add(prefix, meeting.path, holder, 'openapi', meeting.pointer);
      positions.tags(prefix, answer.body, holder);
    }
  }
  return positions.list();
}

/** The document's positions no recorded value meets, for the report. */
export function unmetSchemaPositions(met: readonly TrafficPosition[], doc: OpenApi = readOpenCodeOpenApi()): readonly string[] {
  const pointers = new Set(met.flatMap((position) => [...position.pointers]));
  return openApiPositions(doc).map((position) => position.pointer).filter((pointer) => !pointers.has(pointer));
}

// ------------------------------------------------------------------------------------------------
//                Mutation
// ------------------------------------------------------------------------------------------------

/** Replaces every value present at `path` (`fields[].type`, `data[].capabilities.input[]`) by `replace` of it; returns the replaced values. */
export function replaceAtPath(value: unknown, path: string, replace: (original: unknown) => unknown): unknown[] {
  const replaced: unknown[] = [];
  const tokens = path.split('.').flatMap((segment) => {
    const [key, ...arrays] = segment.split('[]');
    return [...(key ? [key] : []), ...arrays.map(() => '[]')];
  });
  const walk = (current: unknown, [token, ...rest]: readonly string[]): void => {
    if (token === '[]') {
      if (!Array.isArray(current)) return;
      if (rest.length) return current.forEach((entry) => walk(entry, rest));
      current.forEach((entry, index) => {
        if (entry === null || typeof entry === 'object') return;
        replaced.push(entry);
        current[index] = replace(entry);
      });
      return;
    }
    const object = record(current) as Record<string, unknown> | undefined;
    if (token === undefined || !object) return;
    if (rest.length) return walk(object[token], rest);
    const entry = object[token];
    if (entry === undefined || entry === null || typeof entry === 'object') return;
    replaced.push(entry);
    object[token] = replace(entry);
  };
  walk(value, tokens);
  return replaced;
}
