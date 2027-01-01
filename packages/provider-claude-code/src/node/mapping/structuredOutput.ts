// ------------------------------------------------------------------------------------------------
//                structuredOutput.ts - Claude's structured output as the application's schema declares it
// ------------------------------------------------------------------------------------------------
// The application's output schema is the derived set of fields (checklist 6). Each declared string is
// one whole native value, settled; every field the schema does not declare, at any depth (nested
// objects, array items, map values, union branches), is left out, never published altered, and its path is named
// to `onAdditive` for a content-free additive-field diagnostic.

import type { AgentOutputSchema, AgentStructuredOutputResult } from '@agen-ai/agent-protocol';
import { createAgentStructuredOutputCandidate } from '@agen-ai/agent-runtime';

import { claudeCodeCredentialText, claudeCodePublished, currentClaudeCodeCredentialGuard } from '../credentials.js';
import { claudeCodeJoinFitted, type ClaudeCodeFitted } from '../fit.js';
import { nativeRecord, type NativeRecord } from '../sdk/contracts.js';

/** Controlled values must already conform. Do not strip extra properties, parse prose or publish schema paths on rejection. */
export function controlledClaudeCodeStructuredOutput(result: NativeRecord, schema: AgentOutputSchema): AgentStructuredOutputResult {
  const descriptor = Object.getOwnPropertyDescriptor(result, 'structured_output');
  if (!descriptor) return { kind: 'unavailable', reason: 'missing_output' };
  if (!descriptor.enumerable || !('value' in descriptor)) return { kind: 'unavailable', reason: 'invalid_json' };
  const candidate = createAgentStructuredOutputCandidate({ schema, candidate: { kind: 'json_value', value: descriptor.value } });
  if (candidate.kind === 'unavailable') return { kind: 'unavailable', reason: candidate.reason };
  // Recheck at the publication boundary if Claude learned another credential
  // while the terminal was queued. A masked object is no longer the native value.
  return claudeCodePublished(() => currentClaudeCodeCredentialGuard()?.holds(candidate.value)
    ? { kind: 'unavailable' as const, reason: 'provider_error' as const } : candidate);
}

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
