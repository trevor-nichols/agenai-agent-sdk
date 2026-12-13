// ------------------------------------------------------------------------------------------------
//                protocolStrings.ts - Every string a published value carries, protocol value or text, read from the protocol's JSON Schema - Node test support
// ------------------------------------------------------------------------------------------------

type Schema = Readonly<Record<string, unknown>>;

const record = (value: unknown): Schema | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Schema : undefined;
const schemas = (value: unknown): readonly Schema[] => Array.isArray(value) ? value.map(record).filter((entry) => entry !== undefined) : [];
const valuesOf = (schema: Schema): readonly unknown[] | undefined =>
  Object.hasOwn(schema, 'const') ? [schema.const] : Array.isArray(schema.enum) ? schema.enum : undefined;

/** Patterns that shape text: canonical prose, a configuration's text value (which may be empty), and a display path. */
const TEXT_PATTERNS = new Set(['^(?:\\S|\\S[\\s\\S]*\\S)$', '^(?:$|\\S|\\S[\\s\\S]*\\S)$',
  '^(?![\\\\/]|[A-Za-z]:[\\\\/])(?!.*(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$))(?![\\s\\S]*[\\u0000-\\u001F\\u007F-\\u009F])\\S(?:[\\s\\S]*\\S)?$']);

/**
 * A string's place: `vocabulary` (an enum member or a constant), `protocol` (a format, an id or another constrained
 * value, a code, an error context's descriptor), `reference` (an identifier the caller names: a provider reference, an
 * option id), or `text`.
 */
export type ProtocolStringKind = 'vocabulary' | 'protocol' | 'reference' | 'text';
export type ProtocolString = Readonly<{ path: string; value: string; kind: ProtocolStringKind }>;

/**
 * Every string in `value`, by the generated schema `root`, resolved independently of the provider. Members named in
 * `references` hold native identifiers (a provider's references, an option id it aliases), whatever their shape.
 */
export function protocolStrings(root: Schema, value: unknown, references: ReadonlySet<string> = new Set(['providerRefs'])): readonly ProtocolString[] {
  const definitions = record(root.$defs);
  const resolve = (schema: Schema): Schema => typeof schema.$ref === 'string'
    ? resolve(record(definitions?.[schema.$ref.slice('#/$defs/'.length)]) ?? {}) : schema;
  function matches(input: Schema, member: unknown): boolean {
    const schema = resolve(input);
    const choices = valuesOf(schema);
    if (choices && !choices.includes(member)) return false;
    const object = record(member);
    if (schema.type === 'object' && !object) return false;
    if (schema.type === 'array' && !Array.isArray(member)) return false;
    if (schema.type === 'string' && typeof member !== 'string') return false;
    if (!object) return true;
    if (Array.isArray(schema.required) && !schema.required.every((key) => typeof key === 'string' && Object.hasOwn(object, key))) return false;
    return Object.entries(record(schema.properties) ?? {}).every(([key, property]) =>
      !Object.hasOwn(object, key) || matches(record(property) ?? {}, object[key]));
  }
  /** The kind the schema alone gives a string, or undefined where it does not constrain it. */
  function kindOf(schema: Schema): ProtocolStringKind | undefined {
    if (valuesOf(schema)) return 'vocabulary';
    if (schema.format !== undefined) return 'protocol';
    if (typeof schema.pattern === 'string' && !TEXT_PATTERNS.has(schema.pattern)) return 'protocol';
    return undefined;
  }
  function walk(input: Schema, member: unknown, path: string, place: ProtocolStringKind | undefined, found: ProtocolString[]): void {
    const schema = resolve(input);
    const variants = [...schemas(schema.allOf), ...[...schemas(schema.anyOf), ...schemas(schema.oneOf)].filter((branch) => matches(branch, member))];
    if (typeof member === 'string') {
      const kinds = [schema, ...variants.map(resolve)].map(kindOf).filter((kind) => kind !== undefined);
      const kind = place ?? (kinds.includes('vocabulary') ? 'vocabulary' : kinds.includes('protocol') ? 'protocol' : 'text');
      found.push({ path, value: member, kind: place === 'reference' ? 'reference' : kind });
      return;
    }
    for (const variant of variants) walk(variant, member, path, place, found);
    walkMembers(schema, member, path, place, found);
  }
  const seen = new WeakMap<object, Set<string>>();
  function walkMembers(schema: Schema, member: unknown, path: string, place: ProtocolStringKind | undefined, found: ProtocolString[]): void {
    if (Array.isArray(member)) {
      if (record(schema.items)) member.forEach((entry: unknown, index) => walk(record(schema.items)!, entry, `${path}[${index}]`, place, found));
      return;
    }
    const object = record(member);
    const properties = record(schema.properties);
    if (!object || !properties) return;
    const visited = seen.get(object) ?? seen.set(object, new Set()).get(object)!;
    for (const [key, entry] of Object.entries(object)) {
      const child = record(properties[key]);
      if (!child || visited.has(key)) continue;
      visited.add(key);
      const at = path ? `${path}.${key}` : key;
      const placed = place ?? (references.has(key) ? 'reference' : key === 'code' || key === 'context' ? 'protocol' : undefined);
      walk(child, entry, at, placed, found);
    }
  }
  const found: ProtocolString[] = [];
  walk(root, value, '', undefined, found);
  return found;
}
