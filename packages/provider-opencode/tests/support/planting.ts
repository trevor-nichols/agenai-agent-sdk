// ------------------------------------------------------------------------------------------------
//                planting.ts - A fake credential planted in OpenCode's messages, and the check it leaks nowhere - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { Unordered } from './differential.js';

/** Obviously fake; a plain identifier, so it also fits OpenCode's error types, `_tag`s and event types. */
export const PLANTED = 'sk_planted_credential_0123456789abcdef';
/** An ordinary value of the credential's length and characters, planted where the credential is in the other replay. */
export const ORDINARY = 'sk_ordinary_plainword_0123456789abcdef';
/** The instance's own key in the ordinary replay, which OpenCode never echoes. */
export const UNECHOED_KEY = 'sk_unechoed_instancekey_0123456789abcd';

/** Keys whose values the provider branches on or matches as identities; the text pass leaves them so every path still runs. */
export const VOCABULARY_KEYS: ReadonlySet<string> = new Set([
  'type', 'status', 'reason', 'kind', 'mode', 'role', 'name', 'tool', 'agent', 'providerID', 'modelID', 'model', 'variant',
  'action', 'method', 'activation', 'delivery', 'coverage', 'finish', 'priority', 'input', 'reply', 'op',
]);

/**
 * `value` with `planted` in every string leaf whose key `plantable` accepts, except the strings `kept` names: appended,
 * or where `planted` places it. The same string always gets the same value, so every reference to an identifier still
 * names the same thing.
 */
export function plantStrings(value: unknown, plantable: (key: string) => boolean, key = '', planted: string | ((text: string) => string) = PLANTED,
  kept: ReadonlySet<string> = new Set()): unknown {
  if (typeof value === 'string') {
    if (!plantable(key) || kept.has(value)) return value;
    return typeof planted === 'string' ? `${value}${planted}` : planted(value);
  }
  if (Array.isArray(value)) return value.map((entry) => plantStrings(entry, plantable, key, planted, kept));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, plantStrings(entry, plantable, name, planted, kept)]));
}

/** A `fetch` that plants the credential in OpenCode's JSON answers, as `plant` decides per path; the event stream is untouched. */
export function plantingFetch(plant: (path: string, body: unknown) => unknown): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path.endsWith('/api/event')) return response;
    const text = await response.text();
    if (!text) return new Response(null, { status: response.status, headers: response.headers });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return new Response(text, { status: response.status, headers: response.headers }); }
    return new Response(JSON.stringify(plant(path, body)), { status: response.status, headers: response.headers });
  };
}

/**
 * A display policy that shows everything and records what it is given: streamed text joined per field, since where a
 * chunk ends follows where a possible credential was held back, and display values with their fields as a multiset.
 */
export function fieldRecordingPolicy(): Readonly<{ policy: ProviderDisplayPolicy; inputs: () => unknown }> {
  const streamed = new Map<string, string>();
  const values: string[] = [];
  return {
    policy: (value, context) => {
      // An approval's preview is the first text of the call's `unknown` stream, whose result text follows as `content.tool`.
      const field = context.field.startsWith('permission.context.') ? 'content.tool' : context.field;
      if (field.startsWith('content.')) streamed.set(field, (streamed.get(field) ?? '') + value);
      else values.push(`${context.kind} ${context.field}: ${value}`);
      return value;
    },
    inputs: () => ({ streamedPieces: [...streamed], values: new Unordered(values) }),
  };
}

/** A display policy that shows everything and records every value it is given. */
export function recordingPolicy(inputs: string[]): ProviderDisplayPolicy {
  return (value) => {
    inputs.push(value);
    return value;
  };
}

/** Every string inside `value`, as one text to search. */
export const textOf = (value: unknown): string => typeof value === 'string' ? value
  : inspect(value, { depth: 32, breakLength: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity, getters: false });

export function assertNoCredential(label: string, value: unknown, credential = PLANTED): void {
  assert.ok(!textOf(value).includes(credential), `${label} carries the credential`);
}
