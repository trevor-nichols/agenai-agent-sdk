// ------------------------------------------------------------------------------------------------
//                nativeIdentifiers.ts - Which of OpenCode's members hold identifiers and digests, from its own OpenAPI document (item 6)
// ------------------------------------------------------------------------------------------------

import { OPENCODE_RECORDED_IDENTIFIERS, OPENCODE_RECORDED_VOCABULARY } from './nativeIdentifiers.generated.js';

type Json = Readonly<Record<string, unknown>>;

const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

const COMPONENT = '#/components/schemas/';
/**
 * A member named as an identifier or a digest, or a list of them (`id`, `sessionID`, `optionId`, `loginMethodIds`): the
 * provider's own JSON, and the document's plain-text declarations under such a name. OpenCode's native JSON reaches a
 * public result only through members the provider reads by name, so a field a newer OpenCode adds is never published;
 * the additive-field diagnostic names its path.
 */
export const OPENCODE_IDENTIFIER_NAME = /^(?:id|hash|sha256|digest|[A-Za-z]+(?:ID|Id|IDs|Ids))$/u;
/**
 * A JSON Schema's structural keywords, in a native schema a request or evidence carries (an MCP elicitation's form):
 * what its values are, never what they say. A `default` is structure only when it is one of the field's own choices;
 * every other value (a free-text default, `pattern`, `$id`, `$ref`, `$schema`, `examples`, `title`, `description`,
 * `enumNames`, content and extension keywords) is text.
 */
const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(['const', 'enum', 'type', 'format', 'required']);

/** A schema node's own choices: its `enum` members and the `const` of each `oneOf` or `anyOf` branch that has one. */
function choicesOf(node: Json | undefined): readonly unknown[] {
  if (!node) return [];
  const branches = [...list(node.oneOf), ...list(node.anyOf)].flatMap((branch) => (record(branch) && 'const' in record(branch)! ? [record(branch)!.const] : []));
  return [...list(node.enum), ...branches];
}

/** Whether `value`, a node's `default`, is one of its choices (every entry, for a list of the items' choices). */
function choiceDefault(node: Json | undefined, value: unknown): boolean {
  const own = choicesOf(node);
  if (own.some((choice) => choice === value)) return true;
  const items = choicesOf(record(node?.items));
  return Array.isArray(value) && value.length > 0 && value.every((entry) => items.some((choice) => choice === entry));
}
/** A type OpenCode's document declares as an identifier by its own name (`Session.ID`, `Integration.AttemptID`). */
const IDENTIFIER_TYPE = /(?:^|\.)[A-Za-z]*ID$/u;
/** A digest's schema: a fixed number of lowercase hex digits (`MediaHash`). */
const DIGEST_PATTERN = /^\^\[0-9a-f\]\{\d+\}\$$/u;

/** What the installed OpenCode's document says holds an identifier or a digest. */
export interface OpenCodeIdentifierSchema {
  /**
   * Component schemas that are identifiers or digests: the type of every path parameter (what a route addresses), every
   * type the document names an id, and every hex-digest pattern.
   */
  readonly types: ReadonlySet<string>;
  /** The digest types among them. */
  readonly digests: ReadonlySet<string>;
  /**
   * Members that hold an identifier or digest wherever the document declares them: typed as one of `types` (or a list or
   * nullable one), or declared as plain text under an identifier's name (`modelID`, `partID`).
   */
  readonly members: ReadonlySet<string>;
  /**
   * Members typed as an identifier at some declarations and plain text at others (`key`, `start`): identifiers only where
   * the schema types them, text in JSON no schema describes.
   */
  readonly positional: ReadonlySet<string>;
  /** Members the document declares only as vocabulary (an `enum` or a `const`): tags such as `status` and `kind`. */
  readonly vocabulary: ReadonlySet<string>;
}

const componentOf = (schema: Json | undefined) =>
  typeof schema?.$ref === 'string' && schema.$ref.startsWith(COMPONENT) ? schema.$ref.slice(COMPONENT.length) : undefined;

/** Whether `schema` holds an identifier or digest of `types`: one of them, a list of them, or one of them or null. */
function holdsIdentifierType(schema: unknown, types: ReadonlySet<string>, depth = 0): boolean {
  const node = record(schema);
  if (!node || depth > 8) return false;
  const component = componentOf(node);
  if (component !== undefined) return types.has(component);
  if (node.type === 'array') return holdsIdentifierType(node.items, types, depth + 1);
  const branches = list(node.anyOf).length ? list(node.anyOf) : list(node.oneOf);
  const held = branches.filter((branch) => record(branch)?.type !== 'null');
  return held.length > 0 && held.every((branch) => holdsIdentifierType(branch, types, depth + 1));
}

/** Vocabulary: an `enum` or a `const`, a list of them, or a union of them and null. */
function vocabularyOf(schema: unknown, depth = 0): boolean {
  const node = record(schema);
  if (!node || depth > 8) return false;
  if (node.enum !== undefined || node.const !== undefined) return true;
  if (node.type === 'array') return vocabularyOf(node.items, depth + 1);
  const branches = (list(node.anyOf).length ? list(node.anyOf) : list(node.oneOf)).filter((branch) => record(branch)?.type !== 'null');
  return branches.length > 0 && branches.every((branch) => vocabularyOf(branch, depth + 1));
}

/** Plain text: a string with no vocabulary (`enum`, `const`) and no named type of its own, or a list of them. */
function plainText(schema: unknown): boolean {
  const node = record(schema);
  if (!node || componentOf(node) !== undefined) return false;
  if (node.type === 'array') return plainText(node.items);
  return node.type === 'string' && node.enum === undefined && node.const === undefined;
}

/** A named type that is text, not an identifier (`AbsolutePath`): a string with no vocabulary of its own. */
function namedText(schema: unknown, schemas: Json, types: ReadonlySet<string>): boolean {
  const component = componentOf(record(schema));
  const target = component === undefined || types.has(component) ? undefined : record(schemas[component]);
  return target !== undefined && target.type === 'string' && target.enum === undefined && target.const === undefined;
}

/** Whether the property `name`, declared by `schema`, holds an identifier or digest under `identifiers`. */
export function openCodeIdentifierProperty(name: string, schema: unknown, identifiers: OpenCodeIdentifierSchema): boolean {
  return holdsIdentifierType(schema, identifiers.types) || (plainText(schema) && OPENCODE_IDENTIFIER_NAME.test(name));
}

/** Every `properties` declaration in `value`, components and inline answers alike. */
function declarations(value: unknown, into: (name: string, schema: unknown) => void, depth = 0): void {
  if (depth > 64) return;
  if (Array.isArray(value)) {
    for (const entry of value) declarations(entry, into, depth + 1);
    return;
  }
  const node = record(value);
  if (!node) return;
  for (const [key, entry] of Object.entries(node)) {
    if (key === 'properties' && record(entry)) {
      for (const [name, property] of Object.entries(record(entry)!)) {
        into(name, property);
        declarations(property, into, depth + 1);
      }
    } else declarations(entry, into, depth + 1);
  }
}

/** The identifiers and digests the document declares; undefined for a document without components or paths. */
export function openCodeIdentifierSchema(document: unknown): OpenCodeIdentifierSchema | undefined {
  const schemas = record(record(record(document)?.components)?.schemas);
  const paths = record(record(document)?.paths);
  if (!schemas || !paths) return undefined;
  const digests = new Set(Object.entries(schemas).flatMap(([name, schema]) => {
    const pattern = record(schema)?.pattern;
    return typeof pattern === 'string' && DIGEST_PATTERN.test(pattern) ? [name] : [];
  }));
  const types = new Set([...digests, ...Object.keys(schemas).filter((name) => IDENTIFIER_TYPE.test(name))]);
  for (const item of Object.values(paths)) {
    for (const operation of Object.values(record(item) ?? {})) {
      for (const parameter of list(record(operation)?.parameters)) {
        const component = record(parameter)?.in === 'path' ? componentOf(record(record(parameter)?.schema)) : undefined;
        if (component !== undefined && schemas[component] !== undefined) types.add(component);
      }
    }
  }
  const typed = new Set<string>();
  const text = new Set<string>();
  const tags = new Set<string>();
  declarations(document, (name, schema) => {
    if (holdsIdentifierType(schema, types)) typed.add(name);
    else if (plainText(schema) || namedText(schema, schemas, types)) text.add(name);
    else if (vocabularyOf(schema)) tags.add(name);
  });
  const vocabulary = new Set([...tags].filter((name) => !text.has(name) && !typed.has(name)));
  const positional = new Set([...typed].filter((name) => text.has(name) && !OPENCODE_IDENTIFIER_NAME.test(name)));
  const members = new Set([...typed, ...[...text].filter((name) => OPENCODE_IDENTIFIER_NAME.test(name))].filter((name) => !positional.has(name)));
  return { types, digests, members, positional, vocabulary };
}

/** What the guard keeps verbatim in OpenCode's JSON: the members its documents declare as identifiers or vocabulary. */
export type OpenCodeStructuralMembers = Readonly<{ identifiers: ReadonlySet<string>; vocabulary: ReadonlySet<string> }>;

/**
 * What decides from the start, generated at build time from the recorded 2.2.5 document; nothing waits for the installed
 * OpenCode's own, which only adds to it once read.
 */
export const OPENCODE_RECORDED_STRUCTURE: OpenCodeStructuralMembers = Object.freeze({
  identifiers: new Set(OPENCODE_RECORDED_IDENTIFIERS), vocabulary: new Set(OPENCODE_RECORDED_VOCABULARY),
});

export const openCodeStructuralMembers = (known: OpenCodeStructuralMembers, schema: OpenCodeIdentifierSchema): OpenCodeStructuralMembers =>
  Object.freeze({ identifiers: new Set([...known.identifiers, ...schema.members]), vocabulary: new Set([...known.vocabulary, ...schema.vocabulary]) });

const strings = (entry: unknown) => typeof entry === 'string' || (Array.isArray(entry) && entry.every((item) => typeof item === 'string'));

/**
 * Whether `entry`, under `key` of `holder` in OpenCode's JSON, is structure the guard passes verbatim: a schema
 * keyword's value, a `default` that is one of its node's choices; an identifier, digest or tag, or a list of them, by
 * the document or, in the provider's own JSON, by name.
 */
export function openCodeStructural(members: OpenCodeStructuralMembers, key: string, entry: unknown, holder?: Json): boolean {
  if (SCHEMA_KEYWORDS.has(key)) return true;
  if (key === 'default') return choiceDefault(holder, entry);
  return strings(entry) && (members.identifiers.has(key) || members.vocabulary.has(key) || OPENCODE_IDENTIFIER_NAME.test(key));
}
