// ------------------------------------------------------------------------------------------------
//                protocolText.ts - The Agent Protocol's text-bearing fields, from its own JSON Schemas (checklist 6)
// ------------------------------------------------------------------------------------------------
// A field is text-bearing when the protocol's schema for it is a string that admits prose: no enum or
// const, not the protocol's opaque identifier pattern, and a pattern (if any) that accepts words.
// Read from every contract's published JSON Schema, `$ref`s resolved, so a field the protocol adds is
// found without the provider's own list.

import * as schemas from '@agen-ai/agent-protocol/json-schema';

type Node = Readonly<Record<string, unknown>>;
const isNode = (value: unknown): value is Node => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The protocol's opaque identifier: any printable characters, trimmed, no control characters (ids, keys, revisions). */
const IDENTIFIER = '^(?![\\s\\S]*[\\u0000-\\u001F\\u007F-\\u009F])\\S(?:[\\s\\S]*\\S)?$';

/** Whether a string schema admits prose: not an enum, a constant or an identifier, and its pattern (if any) accepts words. */
function prose(node: Node): boolean {
  if (node.type !== 'string' || node.enum !== undefined || node.const !== undefined || node.pattern === IDENTIFIER) return false;
  return typeof node.pattern !== 'string' || new RegExp(node.pattern, 'u').test('words with spaces');
}

/** Every property name whose schema, in any contract, admits prose. */
export function protocolTextFields(): ReadonlySet<string> {
  const found = new Set<string>();
  for (const artifact of Object.values(schemas) as unknown[]) {
    if (!isNode(artifact) || !isNode(artifact.schema)) continue;
    const root: Node = artifact.schema;
    const definitions = isNode(root.$defs) ? root.$defs : {};
    const seen = new Set<unknown>();
    const visit = (node: unknown, key: string | undefined) => {
      if (Array.isArray(node)) { for (const entry of node) visit(entry, key); return; }
      if (!isNode(node)) return;
      if (typeof node.$ref === 'string') {
        const target = definitions[node.$ref.replace('#/$defs/', '')];
        if (seen.has(`${key}:${node.$ref}`)) return;
        seen.add(`${key}:${node.$ref}`);
        visit(target, key);
        return;
      }
      if (key !== undefined && prose(node)) found.add(key);
      for (const [name, value] of Object.entries(node)) {
        if (name === 'properties' && isNode(value)) for (const [property, schema] of Object.entries(value)) visit(schema, property);
        else if (['items', 'prefixItems', 'anyOf', 'oneOf', 'allOf', 'additionalProperties', 'then', 'else'].includes(name)) visit(value, key);
      }
    };
    visit(root, undefined);
  }
  return found;
}
