// ------------------------------------------------------------------------------------------------
//                credentials.ts - Every credential value one Codex instance can hold, replaced by value - Dependencies: diagnostics
// ------------------------------------------------------------------------------------------------

import { codexHttpHeaderName, codexHttpHeaderValue } from './credentialHttp.js';
import { codexOtlpPercentDecodes } from './credentialPercent.js';
import { codexProxyCredentials } from './proxyCredentialEncoding.js';
import { codexTrimCredential } from './credentialNames.js';
import {
  learnCodexConfigurationCredentials, learnCodexHeader, learnCodexPluginCredentials, learnCodexRedactedEntry, type CodexCredentialSink,
} from './credentialSites.js';
import { CODEX_CREDENTIAL_SOURCES } from './credentialSources.js';
import { codexCredentialEnvironment, codexInputSpan, codexNativeText, codexPercentComponent } from './credentialSpellings.js';
import { CODEX_DOTENV_ASSIGNMENTS, codexDotenvParts, type CodexDotenvAssignment, type CodexDotenvEnvironment } from './dotenv.js';
import type { CodexPluginServers } from './pluginServers.js';
import type { CodexRedactedEntry } from './redactedSites.js';
import {
  codexAdmittedReading, codexReadScalar, codexReadStored, codexStoredValue, codexValueSpellings,
  type CodexLearnedValue, type CodexSchemePair, type CodexStoredValue, type CodexValueSource,
} from './credentialValues.js';
import { createCodexKeyDecryption } from './keyDecryption.js';
import type { CodexProviderOptions } from './options.js';
import { codexDecryptedKeyForms, codexPemPrivateKeys } from './storeFields.js';
import {
  projectCodexValue, redactCodexValue, type CodexCredentialValues, type CodexMeasuredSpan, type CodexReplacementSpan, type CodexValueProjection,
} from './streamCredentials.js';

const REDACTED = '[REDACTED]';
const proxyVariables = new Set<string>(CODEX_CREDENTIAL_SOURCES.proxyPassword.sites);
const nativeProxyVariables = new Set<string>(CODEX_CREDENTIAL_SOURCES.proxyBasic.sites);
const otlpVariables = new Set<string>(CODEX_CREDENTIAL_SOURCES.otlpList.sites);

/**
 * The exact credential values one instance gave Codex or Codex was configured to read: the API key the
 * provider supplies, Codex's own credential variables in the environment it was given, and the credential
 * settings Codex documents in the configuration `config/read` returns.
 */
export interface CodexCredentialSet {
  readonly discovery: NonNullable<CodexProviderOptions['credentialDiscovery']>;
  readonly replace: (text: string) => string;
  /** Text the display publishes once it replaced it: a credential its placeholders formed there is never read again. */
  readonly passed: (text: string) => string;
  /** Whether `text` holds a credential of the current set, apart from one the display's placeholders formed in text it passed. */
  readonly exposes: (text: string) => boolean;
  /** Rechecks settled text for whole occurrences when its projection has already ended the native view. */
  readonly withoutExposed: (text: string, resolved?: readonly string[]) => string;
  readonly projectWithoutExposed: (text: string, replacements?: readonly CodexReplacementSpan[], fitted?: boolean) => CodexValueProjection;
  /** Adds the credentials a `config/read` result names; Codex reads the same environment. */
  readonly learnConfiguration: (read: unknown) => void;
  /** Adds the credentials enabled plugins' MCP servers name, read from Codex's plugin cache. */
  readonly learnPluginServers: (servers: CodexPluginServers) => void;
  /**
   * Adds every credential an ambient store holds, at the literal rule's floor unless a documented field says less:
   * whole as it is stored, or, for a settings file's `configured` text, with reference syntax read as references.
   */
  readonly learnStored: (stored: readonly CodexStoredValue[], minimum?: number, schemes?: readonly CodexSchemePair[], source?: CodexValueSource) => void;
  /** Adds the credentials values Codex types `RedactedString` hold, as their layers' files write them. */
  readonly learnRedacted: (entries: readonly CodexRedactedEntry[]) => void;
  /**
   * Adds variables Codex sets in its own environment as it starts (`CODEX_HOME/.env`), learned as the environment's own,
   * and learns again what the process's `config/read` and plugins name with them.
   */
  readonly learnEnvironment: (variables: CodexDotenvEnvironment, opened: Readonly<{ read?: unknown; plugins?: CodexPluginServers }>) => void;
  readonly onLearned: (listener: () => void) => void;
  /** An encrypted key's passphrase attempts ran out their own bound or could not run: its decrypted forms are unknown. */
  readonly onDecryptionUntraced: (listener: () => void) => void;
  /** Whether passphrase attempts on an encrypted key are running or wait for a later run, and how many runs began. */
  readonly decryptionPending: () => boolean;
  readonly decryptionRuns: () => number;
  /** The instance is gone: passphrase attempts stop, a run going included, and report nothing more. */
  readonly dispose: () => Promise<void>;
  readonly values: () => CodexCredentialValues;
}

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};


export function createCodexCredentialSet(input: Readonly<{
  discovery?: CodexCredentialSet['discovery'];
  values?: readonly string[];
  extraSecretValues?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  keyDecryptionTimeoutMs?: number;
}> = {}): CodexCredentialSet {
  let values: CodexCredentialValues = [];
  const learned = new Set<() => void>();
  const untraced = new Set<() => void>();
  /** An encrypted block's decrypted forms, once a value the set protects is its passphrase. */
  const keys = createCodexKeyDecryption({
    values: () => values,
    decrypted(pkcs8) {
      const previous = values;
      for (const form of codexDecryptedKeyForms(pkcs8)) learn(codexReadScalar(codexNativeText('decryptedKey', form)));
      if (values !== previous) for (const listener of learned) listener();
    },
    untraced: () => { for (const listener of untraced) listener(); },
    ...(input.keyDecryptionTimeoutMs === undefined ? {} : { timeoutMs: input.keyDecryptionTimeoutMs }),
  });
  /**
   * A value, and the form a JSON or TOML store writes it in, which a tool printing the store shows: the set's one writer.
   * It takes only what item 6's rules read (`credentialValues.ts` alone makes a `CodexLearnedValue`), so no learning
   * path skips them.
   */
  const add = (value: CodexLearnedValue): void => {
    const reading = codexAdmittedReading(value);
    if (reading === undefined) return;
    let measuredSpans: Map<string, readonly CodexMeasuredSpan[]> | undefined;
    const added: string[] = [];
    for (const { text, span } of codexValueSpellings(value, reading)) {
      const known = (measuredSpans ?? values.measuredSpans)?.get(text) ?? [];
      if (known.some(({ start, end, minimum, byteMinimum }) =>
        start === span.start && end === span.end && minimum === span.minimum && byteMinimum === span.byteMinimum)) continue;
      measuredSpans ??= new Map(values.measuredSpans);
      measuredSpans.set(text, [...known, span]);
      if (known.length === 0) added.push(text);
    }
    if (measuredSpans === undefined) return;
    values = Object.assign([...values, ...added].sort((left, right) => right.length - left.length), { measuredSpans });
    for (const text of added) keys.note(text);
  };
  const learn = (learned: readonly CodexLearnedValue[]) => { for (const value of learned) add(value); };
  /** Codex's launch environment, overlaid by the assignments it loads from its home. */
  let env: Readonly<Record<string, string | undefined>> | undefined = input.env;
  const dotenvAssignments = new Map<string, CodexDotenvAssignment>();
  const environment: CodexCredentialSink['environment'] = (key, name) => {
    const text = env?.[name];
    return text === undefined ? undefined : codexCredentialEnvironment(key, text, dotenvAssignments.get(name)?.source);
  };
  const substitutions: CodexCredentialSink['substitutions'] = (name, learnedValues, token) => {
    const assignment = dotenvAssignments.get(name);
    if (assignment === undefined || assignment.substitutions.length === 0) return;
    for (const value of learnedValues) {
      if (codexAdmittedReading(value) === undefined) continue;
      const { source, start } = value.spelling;
      // Only the credential-bearing range can teach a constituent. A classified scheme prefix is public.
      const tokenStart = start + (value.token?.start ?? 0);
      const tokenEnd = start + (value.token?.end ?? value.text.length);
      const span = codexInputSpan(source, Math.max(tokenStart, token?.start ?? start), tokenEnd);
      if (span === undefined) continue;
      for (const part of codexDotenvParts(assignment, span)) {
        const constituent = source.inputOffsets === undefined
          ? codexStoredValue(codexCredentialEnvironment('dotenvConstituent', part.source.text, part.source), part.span)
          : codexStoredValue(codexPercentComponent('dotenvPercentConstituent', part.source, source.literal ? { ...part.span, literal: true } : part.span));
        learn(codexReadStored(constituent, value.minimum));
      }
    }
  };
  const namedVariable = (key: 'nativeVariable' | 'libraryVariable' | 'designatedVariable', name: string, floor?: number) => {
    const source = environment(key, name);
    if (source === undefined) return;
    const learned = codexReadScalar(source, floor);
    learn(learned);
    substitutions(name, learned);
  };
  const sink: CodexCredentialSink = {
    environment,
    learn,
    substitutions,
    variable: (name, floor) => { if (typeof name === 'string') namedVariable('designatedVariable', name, floor); },
  };
  /** The credentials Codex and its libraries read from the environment without a configured name. */
  const learnVariables = (variables: Readonly<Record<string, string | undefined>>) => {
    for (const name of CODEX_CREDENTIAL_SOURCES.nativeVariable.sites) if (Object.hasOwn(variables, name)) namedVariable('nativeVariable', name);
    for (const name of CODEX_CREDENTIAL_SOURCES.libraryVariable.sites) if (Object.hasOwn(variables, name)) namedVariable('libraryVariable', name);
    for (const name of Object.keys(variables)) {
      if (proxyVariables.has(name)) {
        const source = environment('proxyPassword', name);
        if (source === undefined) continue;
        const { passwords, basics } = codexProxyCredentials(source.text, nativeProxyVariables.has(name));
        for (const basic of basics) learn(codexReadScalar(codexNativeText('proxyBasic', basic)));
        const learned = passwords.flatMap((password) => codexReadScalar(codexPercentComponent('proxyPassword', source, password)));
        learn(learned);
        substitutions(name, learned);
      } else if (otlpVariables.has(name)) {
        const source = environment('otlpList', name);
        if (source === undefined) continue;
        for (const { 0: pair, index } of source.text.matchAll(/[^,]+/gu)) {
          const pairText = codexTrimCredential(pair);
          const equals = pairText.text.indexOf('=');
          if (equals < 0) continue;
          const header = codexTrimCredential(pairText.text.slice(0, equals)).text;
          if (!codexHttpHeaderName(header)) continue;
          const original = pairText.text.slice(equals + 1);
          const trimmed = codexTrimCredential(original);
          const raw = codexOtlpPercentDecodes(trimmed.text) ? trimmed : { text: original, start: 0 };
          const start = index + pairText.start + equals + 1 + raw.start;
          const field = codexPercentComponent('otlpList', source, { start, end: start + raw.text.length });
          if (!field.text || !codexHttpHeaderValue(field.text)) continue;
          // The source variable names the list, never an individual header.
          learnCodexHeader(header, field, sink, name);
        }
      }
    }
  };
  /** A learning call is done: listeners hear of what it added, and passphrase attempts on an encrypted key may begin. */
  const learnedFrom = (previous: readonly string[]) => {
    if (values !== previous) for (const listener of learned) listener();
    keys.schedule();
  };
  for (const value of input.values ?? []) learn(codexReadScalar(codexNativeText('application', value)));
  // A declared value is a secret whole, and so is each private-key block it holds in every form a tool converting it prints.
  for (const value of input.extraSecretValues ?? []) for (const form of [value, ...codexPemPrivateKeys(value)]) learn(codexReadScalar(codexNativeText('application', form)));
  learnVariables(input.env ?? {});
  keys.schedule();

  const placeholderAt = (text: string, at: number, length: number) => {
    for (let start = text.indexOf(REDACTED); start >= 0 && start < at + length; start = text.indexOf(REDACTED, start + 1)) {
      if (at < start + REDACTED.length) return true;
    }
    return false;
  };
  /** Text the display passed where a credential then known overlaps a placeholder, with those credentials. */
  const formed = new Map<string, readonly string[]>();
  const formedIn = (text: string) => {
    let overlaps = false;
    redactCodexValue(text, values, (at, _value, length) => {
      overlaps ||= placeholderAt(text, at, length);
      return true;
    });
    return overlaps;
  };
  /** Judged against the current set: only a match its placeholders formed of a credential known when it passed stays. */
  const keeps = (text: string) => {
    const known = formed.get(text);
    return (at: number, value: string, length: number) =>
      known?.includes(value) === true && placeholderAt(text, at, length);
  };
  const withoutExposed = (text: string, resolved?: readonly string[]) => redactCodexValue(text, values, keeps(text), resolved !== undefined);
  const passed = (text: string) => {
    if (text.includes(REDACTED) && formedIn(text)) formed.set(text, values);
    return text;
  };
  return Object.freeze({
    discovery: input.discovery ?? 'ambient',
    replace: (text: string) => redactCodexValue(text, values),
    passed,
    exposes: (text: string) => withoutExposed(text) !== text,
    withoutExposed,
    projectWithoutExposed: (text: string, replacements?: readonly CodexReplacementSpan[], fitted = false) =>
      projectCodexValue(text, values, keeps(text), replacements, fitted),
    learnConfiguration(read: unknown) {
      const previous = values;
      learnCodexConfigurationCredentials(record(record(read).config), sink);
      learnedFrom(previous);
    },
    learnPluginServers(servers: CodexPluginServers) {
      const previous = values;
      learnCodexPluginCredentials(servers, sink);
      learnedFrom(previous);
    },
    learnStored(stored: readonly CodexStoredValue[], minimum?: number) {
      const previous = values;
      for (const value of stored) learn(codexReadStored(value, minimum));
      learnedFrom(previous);
    },
    learnRedacted(entries: readonly CodexRedactedEntry[]) {
      const previous = values;
      for (const entry of entries) learnCodexRedactedEntry(entry, sink);
      learnedFrom(previous);
    },
    learnEnvironment(variables: CodexDotenvEnvironment, opened: Readonly<{ read?: unknown; plugins?: CodexPluginServers }>) {
      if (Object.keys(variables).length === 0) return;
      const previous = values;
      env = { ...env, ...variables };
      for (const [name, assignment] of variables[CODEX_DOTENV_ASSIGNMENTS] ?? []) dotenvAssignments.set(name, assignment);
      learnVariables(variables);
      if (opened.read !== undefined) learnCodexConfigurationCredentials(record(record(opened.read).config), sink);
      if (opened.plugins !== undefined) learnCodexPluginCredentials(opened.plugins, sink);
      learnedFrom(previous);
    },
    onLearned: (listener: () => void) => { learned.add(listener); },
    onDecryptionUntraced: (listener: () => void) => { untraced.add(listener); },
    decryptionPending: keys.pending,
    decryptionRuns: keys.runs,
    dispose: keys.dispose,
    values: () => values,
  });
}
