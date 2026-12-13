// ------------------------------------------------------------------------------------------------
//                apiKeys.ts - The environment API key the installed Cursor SDK resolves
// ------------------------------------------------------------------------------------------------

import { compareHarnessVersions } from '@agen-ai/provider-kit';
import { CURSOR_API_KEY_VARIABLES } from '../harness.js';

// Before 1.5.1 Cursor reads CURSOR_API_KEY exactly, and an empty value still counts. From 1.5.1
// (stored-credentials.ts) it tries GROK_BUILD_API_KEY, then CURSOR_API_KEY: each name exactly when
// its value is not blank, else the first environment entry whose upper-cased name equals it.
// A version that cannot be compared takes the newest rule.
export type CursorKeyRule = 'exact' | 'prefixed';

export function cursorKeyRule(version: string | undefined): CursorKeyRule {
  return version !== undefined && compareHarnessVersions(version, '1.5.1') === -1 ? 'exact' : 'prefixed';
}

export type CursorKeyEnvironment = Readonly<{
  rule: CursorKeyRule;
  /** The variable Cursor uses when the caller passes no key. */
  selected?: Readonly<{ name: string; value: string }>;
  /** Every value Cursor can resolve as its API key under this rule. */
  values: readonly string[];
  /** Equal while the variables this rule reads are unchanged. */
  fingerprint: string;
}>;

const blank = (value: string | undefined) => value === undefined || value.trim() === '';

export function cursorKeyEnvironment(rule: CursorKeyRule, env: NodeJS.ProcessEnv = process.env): CursorKeyEnvironment {
  if (rule === 'exact') {
    const value = env.CURSOR_API_KEY;
    return { rule, ...(value === undefined ? {} : { selected: { name: 'CURSOR_API_KEY', value } }),
      values: value === undefined ? [] : [value], fingerprint: JSON.stringify([value]) };
  }
  const entries = Object.entries(env).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && CURSOR_API_KEY_VARIABLES.includes(entry[0].toUpperCase()));
  let selected: { name: string; value: string } | undefined;
  for (const name of CURSOR_API_KEY_VARIABLES) {
    const exact = env[name];
    const match = !blank(exact) ? [name, exact!] : entries.find(([key, value]) => key.toUpperCase() === name && !blank(value));
    if (match) { selected = { name: match[0], value: match[1] }; break; }
  }
  return { rule, ...(selected ? { selected } : {}), values: entries.map(([, value]) => value), fingerprint: JSON.stringify(entries) };
}

// What readiness can say about the route Cursor takes without the caller's key: its source and
// variable are named only where every rule the release may follow agrees, which is the one rule
// its version decides, or both when no comparable version does. The newest rule reads every name
// the older one does, so it protects the key either way.
export function cursorKeyReport(version: string | undefined, env: NodeJS.ProcessEnv = process.env) {
  const decided = version !== undefined && compareHarnessVersions(version, '1.5.1') !== undefined;
  const rules: readonly CursorKeyRule[] = decided ? [cursorKeyRule(version)] : ['exact', 'prefixed'];
  const [first, ...others] = rules.map((rule) => cursorKeyEnvironment(rule, env).selected?.name);
  const sources = new Set([first, ...others].map((name) => name === undefined ? 'stored_login' : 'environment'));
  const source = sources.size === 1 ? { authSource: [...sources][0]! } : { authSourceUndetermined: true as const };
  if (first === undefined && others.every((name) => name === undefined)) return source;
  return { ...source, ...others.every((name) => name === first) ? { authVariable: first! } : { authVariableUndetermined: true as const } };
}
