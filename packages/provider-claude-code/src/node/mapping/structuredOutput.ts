// ------------------------------------------------------------------------------------------------
//                structuredOutput.ts - Claude's structured output as the application's schema declares it
// ------------------------------------------------------------------------------------------------
// The application's output schema is the derived set of fields (checklist 6). Each declared string is
// one whole native value, settled; every field the schema does not declare, at any depth (nested
// objects, array items, map values, union branches), is left out, never published altered, and its path is named
// to `onAdditive` for a content-free additive-field diagnostic.

import { claudeCodeCredentialText } from '../credentials.js';
import { claudeCodeJoinFitted, type ClaudeCodeFitted } from '../fit.js';
import { nativeRecord } from '../sdk/contracts.js';

const BRANCHES = ['anyOf', 'oneOf', 'allOf'] as const;

const branches = (schema: unknown): readonly unknown[] => {
  const node = nativeRecord(schema);
  return BRANCHES.flatMap((key) => (Array.isArray(node[key]) ? node[key] as unknown[] : []));
};

/** Every property a schema node declares, its union and intersection branches included. */
function declared(schema: unknown): ReadonlyMap<string, unknown> {
  const found = new Map<string, unknown>(Object.entries(nativeRecord(nativeRecord(schema).properties)));
  for (const branch of branches(schema)) for (const [name, entry] of declared(branch)) if (!found.has(name)) found.set(name, entry);
  return found;
}

function items(schema: unknown): unknown {
  const node = nativeRecord(schema);
  return node.items !== undefined ? node.items : branches(schema).map(items).find((entry) => entry !== undefined);
}

export function claudeCodeStructuredOutput(value: unknown, schema: unknown, onAdditive: (path: ClaudeCodeFitted) => void,
  path: string | ClaudeCodeFitted = 'structured_output'): unknown {
  if (typeof value === 'string') return claudeCodeCredentialText(value);
  if (Array.isArray(value)) return value.map((entry) => claudeCodeStructuredOutput(entry, items(schema), onAdditive, claudeCodeJoinFitted(path, '[]')));
  if (value === null || typeof value !== 'object') return value;
  const properties = declared(schema);
  // A map's schema declares every key, each value by the same schema.
  const map = nativeRecord(schema).additionalProperties;
  const values = map !== null && typeof map === 'object' ? map : undefined;
  return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => {
    // A key in a path is Claude's text: each settled as its own value.
    const at = claudeCodeJoinFitted(path, '.', claudeCodeCredentialText(key));
    if (properties.has(key) || values !== undefined) {
      return [[key, claudeCodeStructuredOutput(entry, properties.has(key) ? properties.get(key) : values, onAdditive, at)]];
    }
    onAdditive(at);
    return [];
  }));
}
