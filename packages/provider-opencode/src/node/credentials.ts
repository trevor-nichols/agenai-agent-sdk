// ------------------------------------------------------------------------------------------------
//                credentials.ts - The credentials one instance hands OpenCode, replaced in all it returns (D32)
// ------------------------------------------------------------------------------------------------

import { openCodePath, type OpenCodeFittedPositions } from './fittedPositions.js';
import type { ParsedOpenCodeConfiguration } from './instanceConfiguration.js';
import { OPENCODE_REQUEST_TIMEOUT_MS } from './constants.js';
import { fitOpenCodeSettledText, type OpenCodeTextForm } from './fit.js';
import type { OpenCodeRawText } from './raw.js';
import type { OpenCodeLaunchResolution } from './configurationEvaluation.js';
import type { OpenCodeConfigurationContext } from './configurationLearning.js';
import { createOpenCodeConfigurationReads, type OpenCodeConfigurationAnswers } from './configurationReads.js';
import { createOpenCodeCredentialSet } from './credentialSet.js';
import { designatedVariables, openCodeSecretVariable } from './credentialRoutes.js';
import { openCodeLearnDesignatedVariables } from './credentialVariables.js';
import { createOpenCodeFittedTexts, type OpenCodeFittedText, type OpenCodeFittedTexts } from './fittedText.js';
import { OPENCODE_RECORDED_STRUCTURE, openCodeIdentifierSchema, openCodeStructural, openCodeStructuralMembers,
  type OpenCodeStructuralMembers } from './nativeIdentifiers.js';
import { openCodeSavedAccountObservations } from './savedAccounts.js';
import { openCodeBasicAuthorization } from './transport/client.js';
import { createOpenCodeReadBudget, openCodeBudgetSignal } from './readBudget.js';

import { createOpenCodeCredentialStreams, type OpenCodeHeldStream, type OpenCodeMirror } from './credentialStream.js';
import { createOpenCodeOutputHolds, type OpenCodeHoldScope } from './outputHolds.js';

export { OPENCODE_CREDENTIAL_PLACEHOLDER } from './credentialStream.js';
/**
 * Whether the set holds every credential OpenCode's routes carry, as far as the provider could read them; never which.
 * `complete` needs the current integration catalog and configuration read, and every header and MCP environment value
 * traced to a substitution, an authorization scheme or a value the application declared.
 */
export type OpenCodeCredentialProtection =
  | Readonly<{ status: 'not_read' | 'complete' }>
  | Readonly<{ status: 'incomplete'; reasons: readonly OpenCodeProtectionReason[] }>;
export type OpenCodeProtectionReason = 'sign_in_routes_unread' | 'configuration_values_untraced' | 'configuration_values_undeclared'
  | 'ambient_credentials_untraced';

export interface OpenCodeCredentialGuard {
  /**
   * `text`, one native value, with every credential value replaced in one pass that never matches into a placeholder,
   * and a run still pending at its end from half a credential on replaced (the settlement rule's view of the value alone).
   */
  readonly redact: (text: string) => string;
  readonly contains: (text: string) => boolean;
  /** Whether `value` is, as a whole, one of the instance's protected values. */
  readonly protects: (value: string) => boolean;
  /**
   * OpenCode's JSON with every free text, raw, settled as a native value; its keys, identifiers and digests, and its
   * structural members (type discriminators, a JSON Schema's `const`, `enum`, `default`, `type`, `format` and `required`)
   * as they are.
   */
  readonly redactValue: <T>(value: T, fitted?: OpenCodeFittedPositions) => T;
  readonly containsValue: (value: unknown) => boolean;
  /**
   * The settlement rule's two views over a public stream (`credentialStream.ts`): `hold` continues its current native value, `settle`
   * ends that value, `value` adds one whole value (`mirrored` for a field that shows it), and `end` settles the stream
   * (its item ended, was cut or torn down). Each returns what both views have resolved, replaced, as fitted text.
   */
  readonly hold: (stream: OpenCodeHeldStream, text: string) => OpenCodeFittedText;
  /** Like `hold`, for native text a byte bound leaves out: matched, never published. */
  readonly withhold: (stream: OpenCodeHeldStream, text: string) => OpenCodeFittedText;
  readonly settle: (stream: OpenCodeHeldStream) => OpenCodeFittedText;
  readonly value: (stream: OpenCodeHeldStream, text: string, mirrored?: boolean) => OpenCodeFittedText;
  readonly end: (stream: OpenCodeHeldStream, later?: string) => OpenCodeFittedText;
  /** A field mirroring the last of `texts` on `stream`: what the stream published, or a renderer of what it would. */
  readonly mirror: (stream: OpenCodeHeldStream, texts: readonly string[]) => OpenCodeMirror;
  /** One whole native value (or the application's own text) as the settlement rule publishes it, with where each placeholder lies. */
  readonly settleValue: (text: string) => OpenCodeFittedText;
  /**
   * Text already published, checked again for whole credentials with the set known now: its placeholders kept, the text
   * between them never judged again by rules (2) and (3).
   */
  readonly recheck: (published: OpenCodeFittedText) => OpenCodeFittedText;
  /**
   * Raw `text` within `maximum` UTF-16 units in `form` (as written by default): settled whole, then cut by the one fitter
   * (`fit.ts`) between units of what it publishes, a placeholder being one. Empty when nothing fits.
   */
  readonly fit: (text: OpenCodeRawText, maximum: number, form?: OpenCodeTextForm) => OpenCodeFittedText;
  /** Settled text as the guard publishes it (`fittedText.ts`): the only maker of fitted text. */
  readonly published: OpenCodeFittedTexts['published'];
  /** The one entry every later guard uses: fitted text rechecked between its spans, any string settled as raw. */
  readonly guard: OpenCodeFittedTexts['guard'];
  readonly derived: OpenCodeFittedTexts['derived'];
  readonly join: OpenCodeFittedTexts['join'];
  readonly verbatim: OpenCodeFittedTexts['verbatim'];
  /** Advances whenever the set of credential values grows. */
  readonly revision: () => number;
  /** An encrypted key still has candidate passphrases to try (`credentialSet.ts`): a turn then warns. */
  readonly keysPending: () => boolean;
  /** Told as attempts begin, or a bound cuts them short with candidates left: every turn running then warns. */
  readonly whenKeysPending: (listener: () => void) => () => void;
  /** A spawned server's password, made after the instance and kept for the instance's lifetime. */
  readonly addServerPassword: (password: string) => void;
  /** Learn the starting process's inline configuration, holding its output while reads are pending. */
  readonly bootstrapInline: (launched: OpenCodeLaunchResolution, scope: OpenCodeHoldScope, signal: AbortSignal) => void;
  /** A connection's configuration and provider reports, and the local sources those reports select. */
  readonly observeReports: (answers: OpenCodeConfigurationAnswers, context: OpenCodeConfigurationContext) => Promise<boolean>;
  /**
   * The installed OpenCode's OpenAPI document (`GET /openapi.json`): the members it declares as identifiers and digests
   * pass verbatim in OpenCode's JSON, beside those named as one.
   */
  readonly observeDocument: (document: unknown) => void;
  /** Whether a connection read OpenCode's integration catalog and configuration for `directory`; false when a read failed after its retries. */
  readonly observeRoutesRead: (read: boolean, directory?: string) => void;
  readonly protection: () => OpenCodeCredentialProtection;
  /**
   * OpenCode's integration catalog (`GET /api/integration[/{id}]`): the variables each integration signs in with. A whole
   * catalog (its `data` a list) settles `observeCatalogChanged`.
   */
  readonly observeIntegrations: (integrations: unknown, context?: OpenCodeConfigurationContext) => void;
  /** OpenCode's saved accounts (`GET /api/credential`): every account's key material joins the set at any length, and nothing else is kept. */
  readonly observeSavedAccounts: (answer: unknown) => void;
  /** A saved-accounts read begins; it settles with whether it finished. The latest begun decides whether the accounts are untraced. */
  readonly savedAccountsRead: () => (finished: boolean) => void;
  /** OpenCode said its catalog changed (`integration.updated`): protection is incomplete until a whole catalog is read again. */
  readonly observeCatalogChanged: () => void;
  /**
   * A read that teaches the set, sent now (a late catalog, a reloaded configuration): every output path waits for it
   * before replacing text, at most `refreshWaitMs` from now, past which it is released with the set as it stands.
   */
  readonly refreshing: (refresh: Promise<unknown>, scope?: OpenCodeHoldScope) => void;
  /** Settles once no refresh is in flight; `undefined` when none is, so output with nothing to wait for stays synchronous. */
  readonly refreshed: () => Promise<void> | undefined;
  /**
   * Reads that teach the set, not yet sent (a server's first reads, before OpenCode is spawned or connected): every
   * output path waits from now until `done`, without bound until `sending`, then at most `refreshWaitMs` from it;
   * `settled` once that wait ends.
   */
  readonly holding: (scope?: OpenCodeHoldScope) => Readonly<{ sending: (withinMs?: number) => void; done: (finished?: boolean) => void; settled: Promise<void> }>;
  /**
   * Called once, with its scope, for each wait whose read did not finish: it failed, was refused, or had not answered by
   * `refreshWaitMs`. Returns what stops the calls.
   */
  readonly whenRefreshLate: (listener: (scope?: OpenCodeHoldScope) => void) => () => void;
  /** `scope`'s held output reached its bound: each of its waits whose read was sent ends now, reported late. */
  readonly expire: (scope: OpenCodeHoldScope) => void;
  /** The instance is disposed: every wait ends, its timers are cleared, and the key attempts stop. */
  readonly dispose: () => void;
}

export interface OpenCodeCredentialGuardOptions {
  /** How long output waits for one refresh of the set: OpenCode's request timeout. */
  readonly refreshWaitMs?: number;
  /** How long one round of opening encrypted keys may take (`keyOpening.ts`). */
  readonly keyOpeningMs?: number;
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
/** The environment OpenCode receives: `env` or the application's, plus `providerEnv`. */
function environmentOf(configuration: ParsedOpenCodeConfiguration): Readonly<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(configuration.environment.env ?? process.env)) if (typeof value === 'string') env[name] = value;
  if (configuration.credentials !== 'harness-login') Object.assign(env, configuration.credentials.providerEnv);
  return env;
}

/**
 * Built once per instance from the routes through which a credential reaches OpenCode, never from a name pattern:
 * `providerEnv`; the values the application declares (`extraSecretValues`); the variables OpenCode's own integration
 * catalog and configuration designate, as the environment OpenCode receives holds them, those that hold a secret
 * (`openCodeSecretVariable`) and never the configuration also listed (a gateway id, a region); the values of OpenCode's
 * documented credential fields in its configuration (`OPENCODE_CONFIG_CONTENT`, and what `GET /api/config` reports), and
 * in its header and MCP environment maps what it substituted, what follows an authorization scheme and a literal a
 * credential name holds; what OpenCode expands into a model's `baseURL` (`variableExpansions.ts`); the key material of
 * OpenCode's saved accounts as it reports them (`savedAccounts.ts`); and server passwords. Values are replaced wherever
 * they occur, whatever variable or key carried them.
 */
export function createOpenCodeCredentialGuard(configuration: ParsedOpenCodeConfiguration, declaredValues: readonly string[] = [],
  options: OpenCodeCredentialGuardOptions = {}): OpenCodeCredentialGuard {
  const env = environmentOf(configuration);
  const waitMs = options.refreshWaitMs ?? OPENCODE_REQUEST_TIMEOUT_MS;
  const holds = createOpenCodeOutputHolds(waitMs);
  const set = createOpenCodeCredentialSet({ holds, ...(options.keyOpeningMs === undefined ? {} : { openingMs: options.keyOpeningMs }) });
  const { values, revision, observe, pending: keysPending } = set;
  /** Members the recorded document, and the installed OpenCode's once read, declare as identifiers, digests or vocabulary. */
  let declared: OpenCodeStructuralMembers = OPENCODE_RECORDED_STRUCTURE;
  const observeDocument = (document: unknown) => {
    const schema = openCodeIdentifierSchema(document);
    if (schema) declared = openCodeStructuralMembers(declared, schema);
  };
  /** The password and its `Basic` token; the scheme is ordinary text, so it never counts toward a hold. */
  const addServerPassword = (password: string) => {
    for (const value of [password, openCodeBasicAuthorization(password).slice('Basic '.length)]) observe({ source: 'serverPassword', value });
  };
  /** Each directory's latest connection: whether it read OpenCode's integration catalog and configuration. */
  const routesRead = new Map<string, boolean>();
  let catalogChanged = false;
  const savedAccounts = { begun: 0, unread: false };
  const savedAccountsRead = () => {
    const reading = ++savedAccounts.begun;
    return (finished: boolean) => { if (savedAccounts.begun === reading) savedAccounts.unread = !finished; };
  };
  const schemeOf = set.tokenRanges;
  const reads = createOpenCodeConfigurationReads({ observe, registerWritten: set.registerWritten });
  const { observed } = reads;
  /**
   * An answer's file reads hold output until they finish, within the guard's wait, even when the read that brought the
   * answer was released first (a server that exits right after it). Whether they finished stays the caller's to report.
   */
  const held = <A extends unknown[]>(read: (...args: A) => Promise<boolean>) => (...args: A): Promise<boolean> => {
    const reading = read(...args);
    holds.refreshing(reading.then(() => true, () => true));
    return reading;
  };
  const protection = (): OpenCodeCredentialProtection => {
    if (routesRead.size === 0 && observed.size === 0) return { status: 'not_read' };
    const reads = [...observed.values()];
    const reasons: OpenCodeProtectionReason[] = [
      ...([...routesRead.values()].includes(false) || catalogChanged ? ['sign_in_routes_unread' as const] : []),
      ...(reads.some(({ untraced }) => untraced > 0) ? ['configuration_values_untraced' as const] : []),
      ...(reads.some(({ ambient }) => ambient > 0) || savedAccounts.unread ? ['ambient_credentials_untraced' as const] : []),
      ...(reads.some(({ literals, ambientLiterals }) => [...literals, ...ambientLiterals].some((literal) => !values.has(literal)))
        ? ['configuration_values_undeclared' as const] : []),
    ];
    return reasons.length === 0 ? { status: 'complete' } : { status: 'incomplete', reasons };
  };
  const observeIntegrations = (value: unknown, context?: OpenCodeConfigurationContext) => {
    const launchEnv = context === undefined ? env : context.launched?.env;
    if (launchEnv) openCodeLearnDesignatedVariables(observe, launchEnv, designatedVariables(value, 'integrations'), true);
    if (Array.isArray((value as { data?: unknown } | null)?.data)) catalogChanged = false;
  };

  if (configuration.credentials !== 'harness-login') {
    for (const [name, value] of Object.entries(configuration.credentials.providerEnv)) {
      if (openCodeSecretVariable(name)) observe({ source: 'providerEnvironment', value });
    }
  }
  for (const value of declaredValues) observe({ source: 'application', value });
  openCodeLearnDesignatedVariables(observe, env, designatedVariables(undefined, 'documented'), false);
  if (configuration.server.kind === 'attach') {
    if (configuration.server.password !== undefined) addServerPassword(configuration.server.password);
  } else reads.learnLiteralInline(env.OPENCODE_CONFIG_CONTENT);

  let pattern: Readonly<{ revision: number; expression: RegExp | null }> | undefined;
  const compiled = () => (pattern?.revision === revision() ? pattern : pattern = { revision: revision(),
    expression: values.size === 0 ? null : new RegExp([...values].sort((a, b) => b.length - a.length).map(escape).join('|'), 'gu') }).expression;
  const texts = createOpenCodeFittedTexts({ values: () => [...values], expression: compiled, scheme: schemeOf });
  const settleValue = texts.native;
  const redact = (text: string) => texts.native(text).text;
  const contains = (text: string) => text !== '' && texts.native(text).text !== text;

  /** Fitted text `fitted` records at a position (a settled draft's) is rechecked there; every other string is raw. */
  function redactValue<T>(value: T, fitted?: OpenCodeFittedPositions, depth = 0, path = ''): T {
    if (typeof value === 'string') {
      const known = fitted?.get(path);
      return (known?.text === value ? texts.recheck(known) : texts.native(value)).text as T;
    }
    if (value === null || typeof value !== 'object' || depth > 64 || ArrayBuffer.isView(value)) return value;
    if (Array.isArray(value)) {
      const next = value.map((entry, index) => redactValue(entry, fitted, depth + 1, openCodePath(path, index)));
      return (next.some((entry, index) => entry !== value[index]) ? next : value) as T;
    }
    let changed = false;
    const next = Object.fromEntries(Object.entries(value).map(([key, entry]) => {
      const safe = openCodeStructural(declared, key, entry, value as Readonly<Record<string, unknown>>) ? entry
        : redactValue(entry, fitted, depth + 1, openCodePath(path, key));
      changed ||= safe !== entry;
      return [key, safe];
    }));
    return (changed ? (Object.isFrozen(value) ? Object.freeze(next) : next) : value) as T;
  }

  function containsValue(value: unknown, depth = 0): boolean {
    if (typeof value === 'string') return contains(value);
    if (value === null || typeof value !== 'object' || depth > 64 || ArrayBuffer.isView(value)) return false;
    return Object.entries(value).some(([key, entry]) => !openCodeStructural(declared, key, entry, value as Readonly<Record<string, unknown>>)
      && containsValue(entry, depth + 1));
  }

  const fit = (text: OpenCodeRawText, maximum: number, form: OpenCodeTextForm = 'verbatim') =>
    texts.published(fitOpenCodeSettledText(settleValue(text), maximum, form) ?? { text: '', spans: [] });

  const { hold, withhold, settle, value, end, mirror } = createOpenCodeCredentialStreams({ values: () => values, publish: texts.published, scheme: schemeOf });

  return Object.freeze({
    ...holds,
    redact, contains, protects: (value: string) => values.has(value), redactValue, containsValue, hold, withhold, settle,
    value, end, mirror, fit, settleValue, recheck: texts.recheck, published: texts.published, guard: texts.guard,
    derived: texts.derived, join: texts.join, verbatim: texts.verbatim,
    revision, keysPending, whenKeysPending: set.whenPending, addServerPassword, observeReports: held(reads.observeReports), observeDocument,
    bootstrapInline(launched: OpenCodeLaunchResolution, scope: OpenCodeHoldScope, signal: AbortSignal) {
      if (signal.aborted || !launched.env.OPENCODE_CONFIG_CONTENT) return;
      const { signal: bounded, dispose } = openCodeBudgetSignal(createOpenCodeReadBudget(waitMs), signal);
      const pending = reads.learnInline(launched, bounded);
      if (pending) holds.refreshing(pending.finally(dispose), scope);
      else dispose();
    },
    observeIntegrations, savedAccountsRead, observeSavedAccounts: (answer: unknown) => {
      for (const observation of openCodeSavedAccountObservations(answer)) observe(observation);
    },
    observeRoutesRead: (read: boolean, directory = '') => { routesRead.set(directory, read); }, protection, observeCatalogChanged: () => { catalogChanged = true; },
    dispose() {
      set.dispose();
      holds.dispose();
    },
  });
}
