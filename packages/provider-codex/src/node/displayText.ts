// ------------------------------------------------------------------------------------------------
//                displayText.ts - The application's display policy over Codex's raw text (D33)
// ------------------------------------------------------------------------------------------------

import path from 'node:path';

import { parseAgentProviderKey } from '@agen-ai/agent-protocol';
import { chunkAgentCanonicalText } from '@agen-ai/agent-runtime';
import { isHostSensitiveMaterialKey, type ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { CodexCredentials } from '../options.js';
import { readCodexCallback } from './applicationCallbacks.js';
import { createCodexCredentialSet, type CodexCredentialSet } from './credentials.js';
import type { CodexJsonValue } from './protocol.js';
import { CODEX_HIDDEN_PROJECTION, codexDisplayBoundary, codexLiteralProjection, joinCodexProjections, projectCodexComposition, projectCodexParts, projectCodexValue, sliceCodexProjection, type CodexTextFragment, type CodexValueProjection } from './streamCredentials.js';
import { createCodexTextChannels, type CodexHeldText, type CodexTextChannels, type CodexTextHold, type CodexTextSource } from './textChannels.js';

export type { CodexHeldText, CodexTextHold, CodexTextSource } from './textChannels.js';
export type { CodexTextFragment } from './streamCredentials.js';

const PROVIDER_KEY = parseAgentProviderKey('codex');
const REDACTED = '[REDACTED]';

/**
 * What Codex text may be shown. Without a policy every value is published as Codex wrote it, except the
 * instance's credentials; with one, the policy sees each raw value, with its field role, before any
 * normalization.
 */
export interface CodexDisplay {
  /** The instance's credentials, which every Codex client tells what `config/read` names. */
  readonly credentials?: CodexCredentialSet;
  readonly publicationBytes?: (value: object) => number;
  /** Display text to publish, or `undefined` when the policy omits it. */
  readonly text: (value: string, field: string) => string | undefined;
  /** What the policy shows of text whose credentials were already replaced, such as a stream's. */
  readonly shown: (value: string, field: string) => string | undefined;
  readonly policyText: (guarded: string, field: string) => string | undefined;
  readonly shownValue: (value: CodexPublishedText, field: string) => CodexPublishedText | undefined;
  /** Whether a native key names a value the policy treats as secret material. */
  readonly sensitiveKey: (key: string) => boolean;
  /** The value with every credential of the instance replaced, for values published outside the policy. */
  readonly withoutCredentials: (value: string) => string;
  readonly onCredentialOmission?: ((reasonCode: string) => void) | undefined;
  /** Text published once its credentials were replaced, which the instance boundary then never reads again. */
  readonly passed: (value: string) => string;
  readonly streamed: CodexTextChannels['streamed'];
  readonly extension: CodexTextChannels['extension'];
  readonly restartValues: CodexTextChannels['restartValues'];
  readonly proveCopies: CodexTextChannels['proveCopies'];
  readonly queueFinal: CodexTextChannels['queueFinal'];
  readonly takeFinal: CodexTextChannels['takeFinal'];
  readonly projected: CodexTextChannels['projected'];
  readonly recordProjection: CodexTextChannels['recordProjection'];
  readonly clearProjections: CodexTextChannels['clearProjections'];
  readonly ended: CodexTextChannels['ended'];
  /** The same display with streams of its own, for one session: Codex's thread and item ids are not unique across sessions. */
  readonly session: (protects?: (value: string) => boolean) => CodexDisplay;
}

export const CODEX_RAW_DISPLAY: CodexDisplay = Object.freeze({
  text: (value: string) => value,
  shown: (value: string) => value,
  policyText: (value: string) => value,
  shownValue: (value: CodexPublishedText) => value,
  sensitiveKey: () => false,
  withoutCredentials: (value: string) => value,
  passed: (value: string) => value,
  streamed: (hold: CodexTextHold, value: string, from: CodexTextSource = 'piece') => from === 'piece' || from === 'patch' ? [{ hold, text: value }] : [],
  extension: (_hold: CodexTextHold, copy: string) => copy,
  restartValues: () => [],
  proveCopies: () => undefined,
  queueFinal: () => undefined,
  takeFinal: () => [],
  projected: () => undefined,
  recordProjection: () => {},
  clearProjections: () => {},
  ended: () => [],
  session: () => CODEX_RAW_DISPLAY,
});

/** The credential values the provider gives Codex: an API key, which Codex receives as `OPENAI_API_KEY`. */
export function codexSuppliedCredentials(credentials: CodexCredentials): readonly string[] {
  return credentials === 'harness-login' ? [] : [credentials.apiKey];
}

/**
 * Codex can echo a credential it was given (an upstream 401 body, a failed command's output), so every
 * exact credential value is replaced by `[REDACTED]` before the policy, or the raw publication, sees it.
 */
export function createCodexDisplay(
  policy: ProviderDisplayPolicy | undefined,
  credentials: CodexCredentialSet | readonly string[] = [],
  publicationBytes?: CodexDisplay['publicationBytes'],
  onCredentialOmission?: CodexDisplay['onCredentialOmission'],
  protectsAccount?: (value: string) => boolean,
): CodexDisplay {
  if (!protectsAccount && !policy && !publicationBytes && !onCredentialOmission && Array.isArray(credentials) && credentials.length === 0) return CODEX_RAW_DISPLAY;
  const set = 'replace' in credentials ? credentials : createCodexCredentialSet({ values: credentials });
  // Nested item diagnostics, retained collaboration state and evidence share this projection.
  // Keep the private account guard local to the verified session, ahead of any application policy.
  const protect = (value: string) => protectsAccount?.(value) ? REDACTED : value;
  const withoutCredentials = (value: string) => set.passed(set.replace(protect(value)));
  const policyText = (value: string, field: string) => {
    const guarded = protect(value);
    return policy === undefined ? guarded : readCodexCallback(
      () => policy(guarded, { field, kind: 'display', providerKey: PROVIDER_KEY }),
      (value): value is string => typeof value === 'string',
    );
  };
  const shownValue = (value: CodexPublishedText, field: string) => {
    const text = policyText(value.text, field);
    if (text === undefined) return undefined;
    if (text === value.text) return value;
    const projection = set.projectWithoutExposed(text);
    set.passed(projection.text);
    return codexProjectedText(projection);
  };
  const shown = (value: string, field: string) => {
    const text = policyText(value, field);
    return text === undefined || text === value ? text : set.passed(set.withoutExposed(text));
  };
  const shared = {
    credentials: set,
    publicationBytes,
    onCredentialOmission,
    text: (value: string, field: string) => shown(withoutCredentials(value), field),
    shown,
    policyText,
    shownValue,
    sensitiveKey: policy === undefined ? () => false : isHostSensitiveMaterialKey,
    withoutCredentials,
    passed: set.passed,
  };
  /**
   * Codex streams text in pieces (model tokens, output reads), so a credential can arrive split across them. A
   * piece continues only its own channel's held text: another channel, another item or another thread never does.
   */
  const session = (protects?: (value: string) => boolean): CodexDisplay => protects
    ? createCodexDisplay(policy, set, publicationBytes, onCredentialOmission, protects)
    : Object.freeze({ ...shared, ...createCodexTextChannels(set), session });
  return session();
}

/** Any JSON value, such as the data of Codex's JSON-RPC error, with the supplied credentials replaced in every string. */
export function codexJsonWithoutCredentials(value: unknown, display: Pick<CodexDisplay, 'withoutCredentials'>): unknown {
  if (typeof value === 'string') return display.withoutCredentials(value);
  if (Array.isArray(value)) return value.map((entry) => codexJsonWithoutCredentials(entry, display));
  return value !== null && typeof value === 'object' ? codexDiagnosticsWithoutCredentials(value, display) : value;
}

/** A diagnostics bag, such as a launcher's error that may quote the environment it was given, without the supplied credentials. */
export function codexDiagnosticsWithoutCredentials(diagnostics: object, display: Pick<CodexDisplay, 'withoutCredentials'>): Record<string, unknown> {
  const entries = Object.entries(diagnostics).map(([key, value]) => [display.withoutCredentials(key), value] as const);
  const reserved = new Set(entries.map(([key]) => key));
  const published = new Map<string, unknown>();
  const nextSuffix = new Map<string, number>();
  for (const [key, value] of entries) {
    let name = key;
    if (published.has(name)) {
      let suffix = nextSuffix.get(key) ?? 2;
      do { name = `${key}#${suffix++}`; } while (reserved.has(name));
      reserved.add(name);
      nextSuffix.set(key, suffix);
    }
    published.set(name, codexJsonWithoutCredentials(value, display));
  }
  return Object.fromEntries(published);
}

// ------------------------------------------------------------------------------------------------
//                Mapping Scope
// ------------------------------------------------------------------------------------------------

let current: CodexDisplay = CODEX_RAW_DISPLAY;
let promptEdits: Set<string> | undefined;

/** Collects field names only while the synchronous request mapper projects the native prompt. */
export function withCodexPromptEdits<T>(edits: Set<string>, map: () => T): T {
  const previous = promptEdits;
  promptEdits = edits;
  try {
    return map();
  } finally {
    promptEdits = previous;
  }
}

export function codexPromptFieldEdited(field: string): void {
  promptEdits?.add(field);
}

function projectText(value: string | readonly CodexTextFragment[], field: string, editPath = field) {
  const guarded = codexGuardedValue(value);
  const shown = current.shownValue(guarded, field);
  if (shown?.text !== guarded.text) codexPromptFieldEdited(editPath);
  return shown;
}

/**
 * Mappers are synchronous functions of one native message, so the display that applies to the raw
 * values they read is the one in scope while they run. Outside a scope, text is published raw.
 */
export function withCodexDisplay<T>(display: CodexDisplay, map: () => T): T {
  const previous = current;
  current = display;
  try {
    return map();
  } finally {
    current = previous;
  }
}

export function codexDisplayText(value: string, field: string): string | undefined {
  return projectText(value, field)?.text;
}

export function codexDisplaySensitiveKey(key: string): boolean {
  return current.sensitiveKey(key);
}

// ------------------------------------------------------------------------------------------------
//                Published Text
// ------------------------------------------------------------------------------------------------

/** An Agent Protocol text field: the role the policy sees, the field's length bound, and whether it is canonical. */
export interface CodexTextField {
  readonly role: string;
  readonly editPath?: string;
  readonly maxLength: number;
  /** Canonical protocol text has content and no surrounding whitespace. */
  readonly canonical: boolean;
}

class PublishedText {
  readonly #source: CodexValueProjection;
  readonly text: string;
  constructor(source: CodexValueProjection, readonly truncated?: true) {
    this.#source = source;
    this.text = source.text;
    Object.freeze(this);
  }

  static source(value: PublishedText): CodexValueProjection {
    return value.#source;
  }
}

export type CodexPublishedText = PublishedText;

export function isCodexPublishedText(value: object): value is CodexPublishedText {
  return value instanceof PublishedText;
}

function codexProjectedText(projection: CodexValueProjection, truncated?: true): CodexPublishedText {
  current.passed(projection.text);
  return new PublishedText(projection, truncated);
}

// A widened string or an open template is an index signature, so it requires no keys.
type LiteralPart<T> = T extends string ? Record<never, never> extends Record<T, never> ? never : T : T;

function literalText(text: string): CodexPublishedText {
  return new PublishedText(codexLiteralProjection(text));
}

/** Provider-authored wording has an identity projection. Native text must retain its source. */
export function codexLiteralText<const T extends string>(text: T & LiteralPart<T>): CodexPublishedText {
  return literalText(text);
}

export type CodexWorkspaceDisplayPath =
  | Readonly<{ kind: 'shown'; path: string }>
  /** The policy rewrote or omitted the path: a redacted path is not a path. */
  | Readonly<{ kind: 'withheld' }>
  /** A path the protocol's display paths cannot carry exactly (outside the workspace, surrounding whitespace, too long). */
  | Readonly<{ kind: 'unrepresentable' }>
  | Readonly<{ kind: 'invalid' }>;

/** Workspace-relative form of a path that has already passed the display policy. */
export function codexShownWorkspacePath(sourcePath: string, workspaceRoot?: string): CodexWorkspaceDisplayPath {
  if (sourcePath !== sourcePath.trim() || /[\u0000-\u001F\u007F-\u009F]/u.test(sourcePath) || /^[A-Za-z]:[\\/]/u.test(sourcePath)) {
    return { kind: 'unrepresentable' };
  }

  let displayPath = sourcePath;
  if (path.isAbsolute(sourcePath)) {
    if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) return { kind: 'unrepresentable' };
    const relativePath = path.relative(
      path.resolve(workspaceRoot),
      path.resolve(sourcePath),
    );
    displayPath = relativePath.length === 0 ? '.' : relativePath;
  }

  const normalizedPath = displayPath.replaceAll('\\', '/');
  if (normalizedPath.length > 500) {
    codexPromptFieldEdited('path');
    return { kind: 'unrepresentable' };
  }
  if (
    normalizedPath.startsWith('/')
    || normalizedPath.startsWith('\\')
    || normalizedPath.split('/').includes('..')
  ) {
    return { kind: 'unrepresentable' };
  }
  return { kind: 'shown', path: normalizedPath };
}

export function codexWorkspacePublishedText(source: CodexPublishedText, workspaceRoot?: string): CodexPublishedText | undefined {
  const shown = codexShownWorkspacePath(source.text, workspaceRoot);
  if (shown.kind !== 'shown') return undefined;
  if (shown.path === source.text) return source;
  const { replacements } = PublishedText.source(source);
  if (!replacements.length || shown.path === '.') return codexProjectedText(codexLiteralProjection(shown.path));

  // Normalize a parallel path with distinct, equal-width tags at the known replacement spans.
  let code = 0xe000;
  const tags = new Set<string>();
  const tagged = source.text.split('');
  for (const span of replacements) {
    while (source.text.includes(String.fromCharCode(code))) code++;
    const tag = String.fromCharCode(code++);
    tags.add(tag);
    tagged.fill(tag, span.start, span.end);
  }
  const normalized = (path.isAbsolute(source.text) ? path.resolve(tagged.join('')) : tagged.join('')).replaceAll('\\', '/');
  const relative = normalized.slice(-shown.path.length);
  const retained = [];
  for (let start = 0; start < relative.length;) {
    const tag = relative[start]!;
    if (!tags.has(tag)) { start++; continue; }
    let end = start + 1;
    while (relative[end] === tag) end++;
    retained.push({ start, end });
    start = end;
  }
  return codexProjectedText({ text: shown.path, replacements: retained });
}

export function codexQuotedPublishedText(source: CodexPublishedText): CodexPublishedText {
  const { replacements } = PublishedText.source(source);
  const offset = (index: number) => JSON.stringify(source.text.slice(0, index)).length - 1;
  return codexProjectedText({ text: JSON.stringify(source.text), replacements: replacements.map(({ start, end }) =>
    ({ start: offset(start), end: offset(end) })) });
}

export function codexSettledPublishedText(source: CodexPublishedText): CodexPublishedText {
  const projection = PublishedText.source(source);
  return codexProjectedText(current.credentials?.projectWithoutExposed(projection.text, projection.replacements, true) ?? projection);
}

export function codexProjectedFinalParts(display: CodexDisplay, raw: readonly string[], role: string): readonly CodexValueProjection[] {
  return projectCodexParts(raw, display.credentials?.values() ?? []).map((projection) => {
    const owned = new PublishedText(projection);
    display.passed(owned.text);
    const shown = display.shownValue(owned, role);
    return shown === undefined ? CODEX_HIDDEN_PROJECTION : PublishedText.source(shown);
  });
}

/** A composed field keeps the raw boundaries of the wording it embeds. */
export function codexJoinPublishedText<const Parts extends readonly (string | CodexPublishedText)[]>(
  ...parts: Parts & { [Index in keyof Parts]: LiteralPart<Parts[Index]> }
): CodexPublishedText {
  return codexProjectedText(joinCodexProjections(parts.map((part) =>
    typeof part === 'string' ? codexLiteralProjection(part) : PublishedText.source(part))));
}

/** Fit the already settled text at whole display units, then trim canonical edges. */
export function boundCodexText(
  source: CodexPublishedText,
  field: Pick<CodexTextField, 'maxLength' | 'canonical'> & { readonly preserveEnds?: true; readonly trimEnd?: true },
): CodexPublishedText | undefined {
  const trimStart = field.canonical;
  const trimEnd = field.canonical || field.trimEnd === true;
  const trim = (value: CodexValueProjection) => {
    const start = trimStart ? value.text.length - value.text.trimStart().length : 0;
    const end = trimEnd ? value.text.trimEnd().length : value.text.length;
    return sliceCodexProjection(value, start, end);
  };
  const fit = (value: CodexValueProjection, limit: number) =>
    trim(sliceCodexProjection(value, 0, Math.min(value.text.length, limit)));
  const projection = trim(PublishedText.source(source));
  const truncated = projection.text.length > field.maxLength;
  if (truncated && field.preserveEnds && field.maxLength > 1) {
    const room = field.maxLength - 1;
    const headRoom = Math.ceil(room / 2);
    const fitTail = (width: number) => {
      const start = codexDisplayBoundary(projection, projection.text.length - width, 'right');
      return { start, value: trim(sliceCodexProjection(projection, start, projection.text.length)) };
    };
    let head = fit(projection, headRoom);
    let tail = fitTail(room - headRoom);
    if (head.text.length + tail.value.text.length < room) {
      // Reuse spare width without bringing the two cuts into the same part of the source.
      const extendedHeadRoom = Math.min(tail.start, room - tail.value.text.length);
      const extendedHead = fit(projection, extendedHeadRoom);
      const grewHead = extendedHead.text.length > head.text.length;
      if (grewHead) head = extendedHead;
      const extendedTail = fitTail(Math.min(projection.text.length - (grewHead ? extendedHeadRoom : headRoom), room - head.text.length));
      if (extendedTail.value.text.length > tail.value.text.length) tail = extendedTail;
    }
    const joined = codexJoinPublishedText(codexProjectedText(head), '…', codexProjectedText(tail.value));
    return codexProjectedText(PublishedText.source(joined), true);
  }
  const fitted = fit(projection, field.maxLength);
  return field.canonical && !fitted.text ? undefined : codexProjectedText(fitted, truncated ? true : undefined);
}

/**
 * The one step every published Codex text takes: the policy sees Codex's raw value once, with its field
 * role, and only the field's Agent Protocol bounds apply to what it shows. A value the policy omits is
 * shown as `[REDACTED]`. Without a policy Codex's text is kept exactly, surrounding whitespace and interior
 * newlines included, except that canonical fields drop surrounding whitespace and blank values.
 */
export function codexPublishedText(value: unknown, field: CodexTextField): CodexPublishedText | undefined {
  if (typeof value !== 'string') return undefined;
  return codexPublishedComposition(value, field);
}

/** An identifier or protocol value quoted in display text gets credential settlement and fitting only. */
export function codexGuardedText(value: unknown, field: CodexTextField): CodexPublishedText | undefined {
  if (typeof value !== 'string') return undefined;
  const guarded = codexGuardedValue(value);
  const bounded = boundCodexText(guarded, field);
  if (bounded?.truncated) codexPromptFieldEdited(field.editPath ?? field.role);
  return bounded;
}

/** A delayed observation retains its raw text and reprojects when the credentials in its session change. */
export function retainCodexNativeText(value: unknown, field: CodexTextField, source: 'display' | 'structural' = 'display'): ((maxLength?: number) => string | undefined) | undefined {
  if (typeof value !== 'string' || (field.canonical && !value.trim())) return undefined;
  const display = current;
  let cached: { resolved: readonly string[] | undefined; projected: CodexPublishedText } | undefined;
  let rewrite: { readonly text: string | undefined } | undefined;
  return (maxLength = field.maxLength) => withCodexDisplay(display, () => {
    const resolved = display.credentials?.values();
    if (!cached || cached.resolved !== resolved) {
      const guarded = codexGuardedValue(value);
      if (!cached && source === 'display') {
        const shown = display.policyText(guarded.text, field.role);
        if (shown !== guarded.text) rewrite = { text: shown };
      }
      const projected = rewrite === undefined || display.credentials === undefined ? guarded
        : codexProjectedText(rewrite.text === undefined ? CODEX_HIDDEN_PROJECTION : display.credentials.projectWithoutExposed(rewrite.text));
      cached = { resolved, projected };
    }
    return boundCodexText(cached.projected, { ...field, maxLength })?.text;
  });
}

/** Format raw native values before the display policy, each settled as ending where it ends. */
export function codexPublishedComposition(value: string | readonly CodexTextFragment[], field: CodexTextField): CodexPublishedText | undefined {
  if (typeof value === 'string' && field.canonical && !value.trim()) return undefined;
  const bounded = boundCodexText(projectText(value, field.role, field.editPath) ?? codexProjectedText(CODEX_HIDDEN_PROJECTION), field);
  if (!bounded) return undefined;
  if (bounded.truncated) codexPromptFieldEdited(field.editPath ?? field.role);
  return bounded;
}

export function codexDelimitedValues(values: readonly string[], delimiter: string): readonly CodexTextFragment[] {
  return values.flatMap<CodexTextFragment>((value, index) => index === 0 ? [value] : [{ literal: delimiter }, value]);
}

/**
 * Streamed text: the policy sees each part of the stream once, after the supplied credentials were replaced
 * across its sources, and what it shows is published in protocol-sized chunks.
 */
export function codexPublishedChunks(value: unknown, role: string, hold?: CodexTextHold, from?: CodexTextSource): readonly string[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  if (hold !== undefined) return current.streamed(hold, value, from).flatMap(codexGuardedHoldChunks);
  return codexGuardedChunks(current.withoutCredentials(value), role);
}

export function codexGuardedHoldChunks({ hold, text, replacements }: CodexHeldText): readonly string[] {
  const original = new PublishedText({ text, replacements: replacements ?? [] });
  const value = current.shownValue(original, hold.stream);
  if (value !== original) codexPromptFieldEdited(hold.stream);
  const shown = value === undefined ? CODEX_HIDDEN_PROJECTION : PublishedText.source(value);
  current.recordProjection(hold, shown);
  return chunkAgentCanonicalText(shown.text).map(current.passed);
}

export function codexGuardedChunks(guarded: string, role: string): readonly string[] {
  if (!guarded) return [];
  const shown = current.shown(guarded, role);
  if (shown !== guarded) codexPromptFieldEdited(role);
  return chunkAgentCanonicalText(shown ?? REDACTED).map(current.passed);
}

export function codexPublishedWhole(value: string | readonly CodexTextFragment[], role: string): string {
  if (value.length === 0) return '';
  return current.passed(projectText(value, role)?.text ?? REDACTED);
}

export function codexTextExtension(hold: CodexTextHold, copy: string): string | undefined {
  return current.extension(hold, copy);
}

export function codexProveTextCopies(copies: readonly CodexHeldText[]): void {
  current.proveCopies(copies);
}

/** Settle native attempt boundaries without resetting the item's public stream. */
export function codexRestartNativeValues(select: (hold: CodexTextHold) => boolean): readonly CodexHeldText[] {
  return current.restartValues(select);
}

export function codexQueueFinalText(hold: CodexTextHold, text: string | undefined, partIndex?: number): void {
  current.queueFinal(hold, text, partIndex);
}

export function codexStreamProjection(hold: Parameters<CodexTextChannels['projected']>[0]): string | undefined {
  return current.projected(hold);
}

export function codexHasStreamProjection(): boolean {
  return current.credentials !== undefined;
}

export function codexRecheckProjection(text: string, resolved = current.credentials?.values() ?? []): string {
  return current.credentials?.withoutExposed(text, resolved) ?? text;
}

/** The text the selected public streams held back before their outcome. */
export function codexEndedStreams(select: (hold: CodexTextHold) => boolean, close?: boolean): readonly CodexHeldText[] {
  return current.ended(select, close);
}

/**
 * For display text whose structured shape cannot carry a rewrite, retain it only if the policy leaves it intact.
 */
export function codexDisplayUnchanged(value: string, role: string): boolean {
  const replaced = current.withoutCredentials(value);
  const shown = current.shown(replaced, role);
  if (shown !== replaced) codexPromptFieldEdited(role);
  return shown === replaced;
}

export function codexWithoutCredentials(value: string): string {
  return current.withoutCredentials(value);
}

export function codexIsWholeCredential(value: string): boolean {
  return current.credentials?.values().includes(value) ?? false;
}

export function codexReportCredentialOmission(reasonCode: string): void {
  current.onCredentialOmission?.(reasonCode);
}

export function codexWithoutComposedCredentials(parts: readonly CodexTextFragment[]): string {
  return codexGuardedValue(parts).text;
}

/** Keep a raw value's projection with the wording that came from it. */
export function codexGuardedValue(value: string | readonly CodexTextFragment[]): CodexPublishedText {
  const values = current.credentials?.values() ?? [];
  const projection = typeof value === 'string' ? projectCodexValue(value, values) : projectCodexComposition(value, values);
  return codexProjectedText(projection);
}

/** Keep native key and string boundaries while adding JSON syntax to preview the arguments. */
export function codexJsonText(value: CodexJsonValue, hide?: (key: string) => boolean): CodexTextFragment[] {
  const parts: CodexTextFragment[] = [];
  const literal = (text: string) => { parts.push({ literal: text }); };
  function write(entry: CodexJsonValue) {
    if (typeof entry === 'string') {
      literal('"');
      parts.push({ jsonString: entry });
      literal('"');
    } else if (Array.isArray(entry)) {
      literal('[');
      entry.forEach((value, index) => {
        if (index > 0) literal(',');
        write(value);
      });
      literal(']');
    } else if (entry !== null && typeof entry === 'object') {
      literal('{');
      Object.entries(entry).forEach(([key, value], index) => {
        if (index > 0) literal(',');
        write(key);
        literal(':');
        write(hide?.(key) ? REDACTED : value);
      });
      literal('}');
    } else {
      literal(JSON.stringify(entry));
    }
  }
  write(value);
  return parts;
}

/**
 * For text a policy's rewrite would make misleading (a path): the value with the instance's credentials
 * replaced, or `undefined` when the policy would show anything else.
 */
export function codexDisplayKept(value: string, role: string): string | undefined {
  const replaced = current.withoutCredentials(value);
  const shown = current.shown(replaced, role);
  if (shown !== replaced) codexPromptFieldEdited(role);
  return shown === replaced ? replaced : undefined;
}
