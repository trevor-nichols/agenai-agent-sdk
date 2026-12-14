// ------------------------------------------------------------------------------------------------
//                apiKeys.ts - The environment API key the installed Cursor SDK resolves
// ------------------------------------------------------------------------------------------------

import { compareHarnessVersions } from '@agen-ai/provider-kit';
import { CURSOR_API_KEY_VARIABLES } from '../harness.js';
import type { CursorProviderOptions } from './options.js';

// Before 1.5.1 Cursor reads CURSOR_API_KEY exactly, and an empty value still counts. From 1.5.1
// (stored-credentials.ts) it tries GROK_BUILD_API_KEY, then CURSOR_API_KEY: each name exactly when
// its value is not blank, else the first environment entry whose upper-cased name equals it.
// A version that cannot be compared takes the newest rule.
export type CursorKeyRule = 'exact' | 'prefixed' | 'extended';

export function cursorKeyRule(version: string | undefined, discovery: CursorProviderOptions['credentialDiscovery'] = 'ambient'): CursorKeyRule {
  // 1.6 also accepts a key file, service-account key and pod identity. Keep the legacy
  // diagnostics for ambient callers. The opt-in must account for possible overrides
  // without probing a default key file or socket, even on an unidentifiable release.
  if (discovery === 'declared-only' && (version === undefined || compareHarnessVersions(version, '1.6.0') !== -1)) return 'extended';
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

function keyEntries(env: NodeJS.ProcessEnv, includeServiceAccount: boolean) {
  const entries: [string, string][] = [];
  for (const name of Object.keys(env)) {
    if (!CURSOR_API_KEY_VARIABLES.includes(name.toUpperCase()) && !(includeServiceAccount && name === 'CURSOR_SERVICE_ACCOUNT_KEY')) continue;
    const value = env[name];
    if (value !== undefined) entries.push([name, value]);
  }
  return entries;
}

// Keep only possible key inputs until we know the release. Preserve case and enumeration order.
export function cursorStartupKeys(discovery: CursorProviderOptions['credentialDiscovery']): NodeJS.ProcessEnv {
  return Object.fromEntries(keyEntries(process.env, discovery === 'declared-only'));
}

export function cursorKeyEnvironment(rule: CursorKeyRule, env: NodeJS.ProcessEnv = process.env): CursorKeyEnvironment {
  if (rule === 'exact') {
    const value = env.CURSOR_API_KEY;
    return { rule, ...(value === undefined ? {} : { selected: { name: 'CURSOR_API_KEY', value } }),
      values: value === undefined ? [] : [value], fingerprint: JSON.stringify([value]) };
  }
  // A key file takes precedence over a service-account input. Include the latter
  // in masking and drift checks but never name it as the selected API key.
  const entries = keyEntries(env, rule === 'extended');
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
export function cursorKeyReport(version: string | undefined, keys: CursorKeyEnvironment) {
  const decided = version !== undefined && compareHarnessVersions(version, '1.5.1') !== undefined;
  const first = keys.selected?.name;
  const others = decided ? [] : [cursorKeyEnvironment('exact').selected?.name];
  if (keys.rule === 'extended' && first === undefined && others.every((name) => name === undefined)) return { authSourceUndetermined: true };
  const sources = new Set([first, ...others].map((name) => name === undefined ? 'stored_login' : 'environment'));
  const source = sources.size === 1 ? { authSource: [...sources][0]! } : { authSourceUndetermined: true as const };
  if (first === undefined && others.every((name) => name === undefined)) return source;
  return { ...source, ...others.every((name) => name === first) ? { authVariable: first! } : { authVariableUndetermined: true as const } };
}
