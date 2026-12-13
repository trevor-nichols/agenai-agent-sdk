// ------------------------------------------------------------------------------------------------
//                protocolShapes.ts - Which strings of a protocol value are text, read from the protocol's schemas
// ------------------------------------------------------------------------------------------------

import { AgentConfigurationCatalogSchema, AgentErrorContextSchema, AgentErrorSchema, AgentEventSchema } from '@agen-ai/agent-protocol/zod';
import { z } from 'zod/v4';

export type ProtocolSchema = z.core.$ZodType;
type Definition = z.core.$ZodTypes['_zod']['def'];

export function protocolDefinition(schema: ProtocolSchema): Definition {
  return (schema as z.core.$ZodTypes)._zod.def;
}

export function unwrapProtocolSchema(schema: ProtocolSchema): ProtocolSchema {
  const def = protocolDefinition(schema);
  switch (def.type) {
    case 'optional':
    case 'nullable':
    case 'readonly':
    case 'default':
    case 'prefault':
      return unwrapProtocolSchema(def.innerType);
    case 'pipe':
      return unwrapProtocolSchema(def.out);
    case 'lazy':
      return unwrapProtocolSchema(def.getter());
    default:
      return schema;
  }
}

function field(schema: ProtocolSchema | undefined, key: string): ProtocolSchema | undefined {
  const def = schema && protocolDefinition(unwrapProtocolSchema(schema));
  return def?.type === 'object' && Object.hasOwn(def.shape, key) ? def.shape[key] : undefined;
}

function element(schema: ProtocolSchema | undefined): ProtocolSchema | undefined {
  const def = schema && protocolDefinition(unwrapProtocolSchema(schema));
  return def?.type === 'array' ? def.element : undefined;
}

function branch(schema: ProtocolSchema | undefined, discriminator: string, tag: string): ProtocolSchema | undefined {
  const def = schema && protocolDefinition(unwrapProtocolSchema(schema));
  return def?.type === 'union' ? def.options.find((option) => option._zod.propValues?.[discriminator]?.has(tag)) : undefined;
}

/** The protocol uses the same canonical text pattern for prose and codes. Codes share one schema instance. */
const CODE = field(AgentErrorSchema, 'code');
/** An error's context names the operation, component and status the provider writes itself: descriptors, never prose. */
const DESCRIPTORS = new Set(['operation', 'component', 'status'].map((key) => field(AgentErrorContextSchema, key)).filter((schema) => schema !== undefined)
  .map(unwrapProtocolSchema));
const patternsOf = (schema: ProtocolSchema | undefined) => schema?._zod.bag.patterns as ReadonlySet<RegExp> | undefined;
const sourcesOf = (schema: ProtocolSchema | undefined) => [...(patternsOf(schema && unwrapProtocolSchema(schema)) ?? [])].map((pattern) => pattern.source);
/** Canonical text, and a configuration's text value, which may also be empty. */
const TEXT_PATTERNS = new Set([...sourcesOf(field(AgentErrorSchema, 'message')),
  ...sourcesOf(field(branch(element(field(AgentConfigurationCatalogSchema, 'fields')), 'fieldKind', 'bounded_text'), 'currentValue'))]);
/** A display path (a tool's working directory, a changed file): text, which its pattern keeps relative and traversal-free. */
const DISPLAY_PATH = (() => {
  const started = field(branch(field(branch(AgentEventSchema, 'type', 'item.started'), 'payload'), 'itemKind', 'command_execution'), 'details');
  const path = field(started, 'workingPath');
  return path && unwrapProtocolSchema(path);
})();

/**
 * Text-bearing: a string the protocol shapes only by length and canonical text, or a display path; never a code, a
 * descriptor, an id (the opaque pattern), an enum member, a format or any other pattern.
 */
export function isProtocolText(schema: ProtocolSchema): boolean {
  const def = protocolDefinition(schema);
  const format = schema._zod.bag.format;
  if (def.type !== 'string' || schema === CODE || DESCRIPTORS.has(schema) || (format !== undefined && format !== 'regex')) return false;
  return schema === DISPLAY_PATH || sourcesOf(schema).every((source) => TEXT_PATTERNS.has(source));
}

/** A text field's bound, and whether it is canonical (no surrounding whitespace). */
export function protocolTextBound(schema: ProtocolSchema): Readonly<{ maximum: number | undefined; canonical: boolean }> {
  const { maximum } = schema._zod.bag as { maximum?: number };
  return { maximum, canonical: sourcesOf(schema).length > 0 };
}

export const isProtocolValid = (schema: ProtocolSchema, value: unknown): boolean => z.core.safeParse(schema, value).success;

export interface ProtocolStrings {
  /** A string at a position the schema shapes (the schema unwrapped), and where it lies from the value (`a/0/b`). */
  readonly string: (value: string, schema: ProtocolSchema, path: string) => string;
  /** A record's key, by the record's key schema; an object's own field names are never visited. */
  readonly key?: (key: string, schema: ProtocolSchema) => string;
  /** A value at a position the protocol does not shape (opaque JSON, a member it does not know). */
  readonly opaque: (value: unknown) => unknown;
}

/**
 * `value` read by `schema`: each string visited with the schema that shapes it, everything else kept, and the same object
 * returned when nothing changed.
 */
export function mapProtocolStrings(value: unknown, schema: ProtocolSchema | undefined, visit: ProtocolStrings, path = ''): unknown {
  const at = (key: string | number) => (path ? `${path}/${key}` : String(key));
  if (value == null) return value;
  if (schema === undefined) return visit.opaque(value);
  schema = unwrapProtocolSchema(schema);
  const def = protocolDefinition(schema);
  switch (def.type) {
    case 'union': {
      const discriminator = (def as Partial<z.core.$ZodDiscriminatedUnionDef>).discriminator;
      const tag = discriminator === undefined || typeof value !== 'object' ? undefined : (value as Record<string, unknown>)[discriminator];
      const chosen = (typeof tag === 'string' ? def.options.find((option) => option._zod.propValues?.[discriminator!]?.has(tag)) : undefined)
        ?? def.options.find((option) => z.core.safeParse(option, value).success);
      return chosen === undefined ? visit.opaque(value) : mapProtocolStrings(value, chosen, visit, path);
    }
    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) return visit.opaque(value);
      const catchall = (def as z.core.$ZodObjectDef).catchall;
      let changed = false;
      const entries = Object.entries(value).map(([key, member]) => {
        const shown = mapProtocolStrings(member, Object.hasOwn(def.shape, key) ? def.shape[key] : catchall, visit, at(key));
        changed ||= shown !== member;
        return [key, shown];
      });
      return changed ? Object.fromEntries(entries) : value;
    }
    case 'record': {
      if (typeof value !== 'object' || Array.isArray(value)) return visit.opaque(value);
      const keyType = unwrapProtocolSchema(def.keyType);
      let changed = false;
      const entries = Object.entries(value).map(([key, member]) => {
        const [shownKey, shown] = [visit.key?.(key, keyType) ?? key, mapProtocolStrings(member, def.valueType, visit, at(key))];
        changed ||= shownKey !== key || shown !== member;
        return [shownKey, shown];
      });
      return changed ? Object.fromEntries(entries) : value;
    }
    case 'array': {
      if (!Array.isArray(value)) return visit.opaque(value);
      const shown = value.map((member: unknown, index) => mapProtocolStrings(member, def.element, visit, at(index)));
      return shown.some((member, index) => member !== value[index]) ? shown : value;
    }
    case 'tuple': {
      if (!Array.isArray(value)) return visit.opaque(value);
      const shown = value.map((member: unknown, index) => mapProtocolStrings(member, def.items[index] ?? def.rest ?? undefined, visit, at(index)));
      return shown.some((member, index) => member !== value[index]) ? shown : value;
    }
    case 'string':
      return typeof value === 'string' ? visit.string(value, schema, path) : visit.opaque(value);
    case 'unknown':
    case 'any':
    case 'custom':
      return visit.opaque(value);
    default:
      return value;
  }
}
