// ------------------------------------------------------------------------------------------------
//                credentials.ts - Credential sources and shared browser-login protection
// ------------------------------------------------------------------------------------------------

import { awaitSignal, createAbortScope } from '@agen-ai/provider-kit';
import { CURSOR_DEFAULT_SETTING_SOURCES } from '../index.js';
import { cursorKeyEnvironment, cursorStartupKeys } from './apiKeys.js';
import { declaredSecret, openedKeyForms } from './declaredForms.js';
import { createUnlockAttempts } from './unlockAttempts.js';
import { readCursorMcpAuthCredentials } from './mcpAuthStore.js';
import { readCursorSdkAuthCredentials } from './sdkAuthStore.js';
import { cursorConvertedText, cursorCredentialReadings, cursorCredentialSpelling, cursorJsonCredentialSpelling, cursorLearnedForms, isCursorCredentialValue,
  type CursorCredentialForm, type CursorSchemeToken } from './credentialValues.js';
import { inlineCursorMcpCredentials, readCursorMcpCredentials } from './mcpCredentials.js';
import type { CursorCredentialRoute, CursorProviderOptions } from './options.js';

export const cursorCredentialPlaceholder = '[REDACTED]';
export const cursorCredentialDiscoveryCode = 'cursor_credential_discovery_timeout';
export const cursorCredentialUrlUntracedCode = 'cursor_mcp_credential_url_untraced';
export type CursorCredentialWarning = typeof cursorCredentialDiscoveryCode | typeof cursorCredentialUrlUntracedCode;
const discoveryTimeoutMs = 1_000;
const authKey = Symbol.for('@agen-ai/provider-cursor/login-credential-guards');
interface SharedLogin {
  readonly values: CredentialRanges;
  revision: number;
  listeners?: Set<(values: readonly string[]) => void>;
  instances: number;
}
const globals: typeof globalThis & { [authKey]?: Map<string, SharedLogin> } = globalThis;
const loginGuards = globals[authKey] ??= new Map<string, SharedLogin>();

// The SDK sends INFERENCE_PROXY_JWT trimmed on every agent request unless that is
// blank or starts with "$" (977.js Oe()), so like CURSOR_API_KEY it keeps any length.
function inferenceProxyForms(raw = process.env.INFERENCE_PROXY_JWT) {
  const sent = raw?.trim();
  return sent && !sent.startsWith('$') ? cursorLearnedForms('inference-proxy', raw) : [];
}

export function cursorStartupCredentials(discovery: CursorProviderOptions['credentialDiscovery']) {
  return { keys: cursorStartupKeys(discovery), proxy: inferenceProxyForms() };
}

// A protected value is also protected as JSON writes it, so a key printed from a JSON file or
// relayed inside JSON stays hidden. A blank value would match everywhere and is never protected.
function protectedForms(form: CursorCredentialForm) {
  const { value } = form;
  if (!value.trim()) return [];
  if (form.wholeOnly || form.authoredJson) return [form];
  const escaped = cursorCredentialSpelling(form, (from, to) => cursorJsonCredentialSpelling(value.slice(from, to)));
  return escaped.value === value ? [form] : [form, escaped];
}

type CredentialRanges = Map<string, readonly CursorSchemeToken[]>;

function addRange(ranges: CredentialRanges, value: string, range?: CursorSchemeToken) {
  const previous = ranges.get(value) ?? [];
  if (!range) {
    if (ranges.has(value)) return false;
    ranges.set(value, previous);
    return true;
  }
  if (previous.some(({ at, count }) => at === range.at && count === range.count)) return false;
  ranges.set(value, [...previous, range]);
  return true;
}

function learnForms(ranges: CredentialRanges, found: Iterable<CursorCredentialForm>) {
  const learned = new Set<string>();
  for (const observation of found) for (const { value, token, wholeOnly } of protectedForms(observation)) {
    if (addRange(ranges, value, wholeOnly ? undefined : token ?? { at: 0, count: value.length })) learned.add(value);
  }
  return [...learned];
}

function declaredForms(value: string): CursorCredentialForm[] {
  return isCursorCredentialValue(value) ? [{ value }, ...cursorCredentialReadings(value)] : [];
}

export function createCursorCredentialGuard(route: CursorCredentialRoute, options: CursorProviderOptions,
  reportWarning?: (warning: CursorCredentialWarning) => void, discovery: CursorProviderOptions['credentialDiscovery'] = 'ambient') {
  const ambient = discovery === 'ambient';
  const declared = (options.extraSecretValues ?? []).map((value) => declaredSecret(value));
  const locking = declared.some((secret) => secret.locked.length > 0);
  // Any protected value may be the passphrase of a declared locked key, which then is protected
  // in its decrypted forms too.
  const attempts = createUnlockAttempts(declared.flatMap((secret) => secret.locked), (opened) => {
    learn(openedKeyForms(opened).flatMap(declaredForms));
  });
  // Attempts started by a value no publication waits for, such as a login key another
  // instance records mid-turn; a store re-read's publication waits for its own.
  const unheldListeners = new Set<() => void>();
  // The first refresh's store reads learn their values before any attempt starts.
  let firstRefresh: (() => void) | undefined = attempts.reading();
  function offer(raw: readonly string[], held: boolean) {
    if (attempts.offer(raw) && !held) for (const listener of unheldListeners) listener();
  }
  const routeForms = (shown: CursorCredentialRoute) => [
    ...[shown.inheritedApiKey, ...shown.inheritedKeys ?? []].flatMap((value) => cursorLearnedForms('key-environment', value)),
    // The SDK uses any defined key option as given and sends `Bearer ${key}` (stored-credentials.ts, executor-common.ts).
    ...shown.kind === 'api_key_option' && shown.apiKey !== undefined
      ? cursorLearnedForms('api-key-option', cursorConvertedText(shown.apiKey)) : [],
  ];
  const values: CredentialRanges = new Map();
  let inlineUrlUntraced = false;
  const declaredValues = options.extraSecretValues;
  const listeners = new Set<(values: readonly string[]) => void>();
  const sources = options.settingSources ?? CURSOR_DEFAULT_SETTING_SOURCES;
  const all = sources.length === 1 && sources[0] === 'all';
  const project = ambient && (all || sources.includes('project'));
  // Cursor reads its MCP OAuth store whatever the setting sources are.
  const global = ambient ? [...(['user', 'plugins'] as const).filter((source) => all || sources.includes(source)), 'auth' as const] : [];
  type Discovery = { readonly ready: Promise<readonly CursorCredentialWarning[]>; readonly cancel: () => void; owners: number };
  const discoveries = new Map<string | symbol, Discovery>();
  const lifetime = new AbortController();

  let home: string | undefined;
  let shared: SharedLogin | undefined;
  let sharedRevision = -1;
  let current: { secrets: readonly string[]; tokens: ReadonlyMap<string, readonly CursorSchemeToken[]> };
  function snapshot() {
    const revision = shared?.revision ?? 0;
    if (revision === sharedRevision) return current;
    const tokens = new Map(values);
    for (const [value, ranges] of shared?.values ?? []) {
      if (ranges.length === 0) addRange(tokens, value);
      else for (const range of ranges) addRange(tokens, value, range);
    }
    const secrets = [...tokens.keys()].sort((a, b) => b.length - a.length);
    sharedRevision = revision;
    current = { secrets, tokens };
    return current;
  }
  function learn(found: readonly CursorCredentialForm[], held = false) {
    offer([...new Set(found.map(({ value }) => value))], held);
    const changed = learnForms(values, found);
    if (changed.length === 0) return;
    sharedRevision = -1;
    for (const listener of listeners) listener(changed);
  }
  // A login key another instance records on the shared auth path may open this instance's keys.
  const learnShared = (found: readonly string[]) => { offer(found, false); };
  function scan(source: 'project' | 'user' | 'plugins' | 'auth' | 'login', cwd?: string,
    scope: string | symbol = source === 'project' ? `project:${cwd}` : source === 'login' ? `login:${home}` : source, held = false) {
    const pending = discoveries.get(scope);
    if (pending) return pending;
    const ready = Promise.withResolvers<readonly CursorCredentialWarning[]>();
    const controller = new AbortController();
    const entry: Discovery = { ready: ready.promise, cancel: () => finish('canceled'), owners: 0 };
    discoveries.set(scope, entry);
    const read = attempts.reading();
    let settled = false;
    let urlUntraced = false;
    function finish(result: 'complete' | 'incomplete' | 'canceled') {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      discoveries.delete(scope);
      if (result !== 'complete') controller.abort();
      read();
      const warnings: CursorCredentialWarning[] = result === 'complete' ? [] : [cursorCredentialDiscoveryCode];
      if (urlUntraced) warnings.push(cursorCredentialUrlUntracedCode);
      ready.resolve(warnings);
    }
    const timer = setTimeout(() => finish('incomplete'), discoveryTimeoutMs);
    let skipped = false;
    const options = {
      signal: controller.signal, skipUnreadable: () => { skipped = true; },
      declaredValues, urlUntraced: () => { urlUntraced = true; }, found: (found: readonly CursorCredentialForm[]) => { learn(found, held); },
    };
    const reading = source === 'auth' ? readCursorMcpAuthCredentials(options)
      : source === 'login' ? readCursorSdkAuthCredentials(home!, options) : readCursorMcpCredentials(cwd, [source], options);
    const discovery = reading.then((found) => {
      if (settled) return;
      if ('spellings' in found) learn([...Array.from(found.opaque, (value) => ({ value })), ...found.spellings], held);
      else learn(found, held);
    });
    void discovery.then(() => finish(skipped ? 'incomplete' : 'complete'), () => finish('incomplete'));
    return entry;
  }
  function waitForDiscovery(scopes: readonly Discovery[], signal: AbortSignal) {
    for (const entry of scopes) entry.owners++;
    const operation = Promise.all(scopes.map(({ ready }) => ready)).then((results) => results.flat());
    return awaitSignal({ operation, signal }).finally(() => {
      for (const entry of scopes) if (--entry.owners === 0) entry.cancel();
    });
  }
  async function rescan(source: 'plugins' | 'auth', signal: AbortSignal): Promise<readonly CursorCredentialWarning[]> {
    if (signal.aborted) return [cursorCredentialDiscoveryCode];
    const entry = scan(source, undefined, Symbol(), true);
    signal.addEventListener('abort', entry.cancel, { once: true });
    let warnings: readonly CursorCredentialWarning[];
    try { warnings = await entry.ready; }
    finally { signal.removeEventListener('abort', entry.cancel); }
    // The publication this re-read holds also waits for the attempts its values started.
    const opening = unlocking(signal);
    return opening ? [...warnings, ...await opening] : warnings;
  }
  // Publication waits for passphrase attempts in flight, under their own bound; native work never does.
  // A waiter whose signal aborts stops waiting at once and leaves no timer behind.
  function unlocking(signal?: AbortSignal): Promise<readonly CursorCredentialWarning[]> | undefined {
    return attempts.pending(signal)?.then((complete) => complete ? [] : [cursorCredentialDiscoveryCode]);
  }
  function cancelDiscovery() {
    lifetime.abort();
    for (const [key, entry] of discoveries) if (typeof key === 'string') entry.cancel();
  }
  learn([...declared.flatMap((secret) => secret.forms.flatMap(declaredForms)), ...routeForms(route), ...inferenceProxyForms()]);
  const inline = inlineCursorMcpCredentials(options.mcpServers, { declaredValues, urlUntraced: () => { inlineUrlUntraced = true; } });
  learn([...Array.from(inline.opaque, (value) => ({ value })), ...inline.spellings]);
  return {
    ambient,
    snapshot,
    // Earlier inputs can still appear in SDK output. Apply the resolved release's rule
    // to each snapshot without changing which credentials the SDK will use.
    adoptRoute(next: CursorCredentialRoute, startup: readonly ReturnType<typeof cursorStartupCredentials>[]) {
      const rule = next.keyEnvironment?.rule ?? 'exact';
      const prior = startup.flatMap(({ keys, proxy }) => [...proxy,
        ...cursorKeyEnvironment(rule, keys).values.flatMap((value) => cursorLearnedForms('key-environment', value))]);
      learn([...prior, ...routeForms(next), ...inferenceProxyForms()]);
    },
    refreshMcpCredentials(workspaces: readonly string[] = [], signal?: AbortSignal, report = true) {
      lifetime.signal.throwIfAborted();
      signal?.throwIfAborted();
      learn(inferenceProxyForms());
      // The SDK's own auth store is read once the authentication port has shared its path.
      const scopes = [...global, ...(home ? ['login' as const] : [])].map((source) => scan(source));
      if (project) for (const cwd of new Set(workspaces)) scopes.push(scan('project', cwd));
      firstRefresh?.();
      firstRefresh = undefined;
      if (scopes.length === 0 && !inlineUrlUntraced && !attempts.failed) return;
      const scope = signal ? createAbortScope({ ownerSignal: lifetime.signal, callerSignal: signal }) : undefined;
      return waitForDiscovery(scopes, scope?.signal ?? lifetime.signal).then((results) => {
        const warnings = new Set(results);
        if (inlineUrlUntraced) warnings.add(cursorCredentialUrlUntracedCode);
        // A passphrase worker that failed leaves a declared key's decrypted forms possibly unknown.
        if (attempts.failed) warnings.add(cursorCredentialDiscoveryCode);
        if (report) for (const warning of warnings) reportWarning?.(warning);
        return [...warnings];
      }).finally(() => scope?.dispose());
    },
    // Without discovery, omit the publication holds entirely. The executor can install a
    // plugin or save new MCP tokens after the preflight read on an ambient instance.
    publicationRefresh: ambient ? {
      refreshExecutedPlugins: (signal: AbortSignal) => rescan('plugins', signal),
      refreshMcpAuth: (signal: AbortSignal) => rescan('auth', signal),
    } : {},
    unlocking,
    onUnheldAttempts(listener: () => void) {
      unheldListeners.add(listener);
      return () => { unheldListeners.delete(listener); };
    },
    cancelDiscovery,
    share(path: string) {
      if (!ambient) return;
      home = path;
      shared = loginGuards.get(path) ?? { values: new Map(), revision: 0, instances: 0 };
      loginGuards.set(path, shared);
      shared.instances++;
      if (locking) (shared.listeners ??= new Set()).add(learnShared);
      sharedRevision = -1;
      // Login keys recorded on this path before this instance attached.
      offer([...shared.values.keys()], false);
    },
    recordLoginKey(value: unknown) {
      if (!shared) return;
      const raw = cursorLearnedForms('login-key', value);
      offer(raw.map((form) => form.value), false);
      const learned = learnForms(shared.values, raw);
      if (!learned.length) return;
      shared.revision++;
      for (const listener of shared.listeners ?? []) listener(learned);
    },
    onCredentialLearned(listener: (values: readonly string[]) => void) {
      listeners.add(listener);
      const loginListeners = shared && (shared.listeners ??= new Set());
      loginListeners?.add(listener);
      return () => { listeners.delete(listener); loginListeners?.delete(listener); };
    },
    release() {
      cancelDiscovery();
      for (const entry of discoveries.values()) entry.cancel();
      attempts.close();
      shared?.listeners?.delete(learnShared);
      if (home && shared && --shared.instances === 0) loginGuards.delete(home);
      home = undefined;
      shared = undefined;
      sharedRevision = -1;
    },
  };
}
