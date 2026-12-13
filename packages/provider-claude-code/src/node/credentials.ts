// ------------------------------------------------------------------------------------------------
//                credentials.ts - Instance credential guard before every public boundary (checklist 6)
// ------------------------------------------------------------------------------------------------
// The guard replaces each credential value with one placeholder, in a single pass, wherever it appears:
// text, values and structured output. It never withholds output or ends a turn. Machine identifiers and
// digests (Claude's session id, message uuids, tool-use and task ids, fork anchors, model and option ids)
// are not text: they pass verbatim, and only an optional one that equals a protected value as a whole is
// left out, with a content-free warning (`claudeCodeOptionalId`). What counts as a replaced run is D56's formal statement, implemented
// once in credentialText.ts: a native value is settled whole (`settleClaudeCodeValue`) and fitted (fit.ts), and the fitted text
// travels as its own type to the public boundary (credentialData.ts). There the guard replaces only whole credentials learned
// since, between the fitted text's atomic spans, and settles any other string as the raw value it is.

import { AsyncLocalStorage } from 'node:async_hooks';
import { AgentProviderSessionCleanupError } from '@agen-ai/agent-runtime';

import {
  CLAUDE_CODE_REPORT_VALUES, createClaudeCodeDataProjector, markClaudeCodePublished, type ClaudeCodeDataMode,
} from './credentialData.js';
import { createClaudeCodeRedactor, type ClaudeCodePublicStream, type ClaudeCodeSegment, type ClaudeCodeStreamEntry } from './credentialText.js';
import {
  claudeCodeProviderFitted, claudeCodeProviderText, claudeCodeSettledText, fitClaudeCodePublished, type ClaudeCodeFitted, type ClaudeCodePublishedPart,
  type ClaudeCodePublishedText,
} from './fit.js';

export { CLAUDE_CODE_PLACEHOLDER, type ClaudeCodePublicStream } from './credentialText.js';
export { CLAUDE_CODE_TEXT_FIELDS, type ClaudeCodeDataMode, type ClaudeCodeDraft } from './credentialData.js';
import type { ClaudeCodeDraft } from './credentialData.js';
import { claudeCodeLearnedText, claudeCodeProtectionForms, type ClaudeCodeLearnedValue } from './credentialVariables.js';

const storage = new AsyncLocalStorage<ClaudeCodeCredentialGuard | undefined>();

export interface ClaudeCodeCredentialGuard {
  /** Whether a value equals a protected value as a whole. */
  readonly protects: (value: string) => boolean;
  /** Values Claude Code reports from its own configuration; every open stream matches them from its next resolution on. */
  readonly learn: (values: readonly ClaudeCodeLearnedValue[]) => void;
  /** How many times the set has grown: published output built under an older set is built again at the boundary. */
  readonly generation: () => number;
  /** One whole native value, ending where it ends. */
  readonly redact: (text: string) => string;
  /** The same settlement as segments, each placeholder marked by the settlement itself. */
  readonly settle: (text: string) => readonly ClaudeCodeSegment[];
  /** The same settlement's segments between raw positions `from` and `to`. */
  readonly settleRange: (text: string, from: number, to?: number) => readonly ClaudeCodeSegment[];
  /** Text a public stream already resolved: whole occurrences only. */
  readonly redactChunk: (text: string) => string;
  /**
   * Nested values converted (field names never); unchanged values keep their identity. Fitted text keeps its spans in every mode.
   * `native`: every other string, each a whole native value. `published`: text-bearing fields only, each kept within its own
   * length. `report`: every other string but the report's protocol values.
   */
  readonly replaceData: <Value>(value: Value, mode?: ClaudeCodeDataMode) => Value;
  /** One string or fitted text at `field` (undefined for a bare value), as `replaceData` judges it there. */
  readonly replaceField: (value: string | ClaudeCodeFitted, field: string | undefined, mode?: ClaudeCodeDataMode) => string;
  /** A public stream fed by native values, settled within each value and across the stream's concatenation. */
  readonly stream: () => ClaudeCodePublicStream;
  /** Whether the guard would change this raw value anywhere. */
  readonly holds: (value: unknown) => boolean;
  readonly protectError: (error: unknown) => unknown;
  readonly protectStderr: (callback: (chunk: Uint8Array) => void) => Readonly<{
    write: (chunk: Uint8Array) => void;
    finish: () => void;
  }>;
}

class ClaudeCodePrivateCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeCodePrivateCredentialError';
  }
}

export function withClaudeCodeCredentials<Value>(guard: ClaudeCodeCredentialGuard | undefined, operation: () => Value): Value {
  return storage.run(guard, operation);
}

export function currentClaudeCodeCredentialGuard(): ClaudeCodeCredentialGuard | undefined {
  return storage.getStore();
}

/** One whole native value settled and fitted. */
export function claudeCodeCredentialText(value: string): ClaudeCodeFitted {
  return fitClaudeCodePublished(settleClaudeCodeValue(value), Number.POSITIVE_INFINITY).fitted;
}

/** A field derived from one native value by cutting it between raw positions (a relative path, an MCP tool's server or name). */
export function claudeCodeCredentialRange(value: string, from: number, to = value.length): ClaudeCodeFitted {
  const guard = storage.getStore();
  const range = guard ? claudeCodeSettledText(guard.settleRange(value, from, to)) : claudeCodeProviderText(value.slice(from, to));
  return fitClaudeCodePublished(range, Number.POSITIVE_INFINITY).fitted;
}

/** One whole native value settled as ending where the value ends, as published text a bound may fit. */
export function settleClaudeCodeValue(value: string, guard = storage.getStore()): ClaudeCodePublishedText {
  return guard ? claudeCodeSettledText(guard.settle(value)) : claudeCodeProviderText(value);
}

const unguarded = createClaudeCodeRedactor([]);

declare const streamText: unique symbol;
/** Text a public stream settled across its whole stream: the only text a `content.delta` carries (turn/publication.ts). */
export type ClaudeCodeStreamText = string & { readonly [streamText]: true };

/** A public stream whose every result is stream text. */
export interface ClaudeCodeSettledStream {
  push(id: string, at: number, text: string): ClaudeCodeStreamText;
  write(entries: readonly ClaudeCodeStreamEntry[]): ClaudeCodeStreamText;
  end(...ids: readonly string[]): ClaudeCodeStreamText;
  settle(): ClaudeCodeStreamText;
}

/** A public stream for the current instance's guard (text passes unchanged without one). */
export function claudeCodeCredentialStream(): ClaudeCodeSettledStream {
  return (storage.getStore()?.stream() ?? unguarded.stream()) as unknown as ClaudeCodeSettledStream;
}

/** One whole native value published as a stream of its own (a local command's output, a block's final text): settled. */
export function claudeCodeWholeStreamText(value: string): ClaudeCodeStreamText {
  return claudeCodeCredentialText(value).text as ClaudeCodeStreamText;
}

/** Rendered text in pieces: provider text, or a segment of the native value `value` names (segments sharing a name are one value). */
export interface ClaudeCodeTextPiece {
  readonly text: string;
  readonly value?: string;
}

/** Pieces as a public stream's entries from `at`: each named native value on its own, each provider piece apart. */
export function claudeCodeStreamEntries(pieces: readonly ClaudeCodeTextPiece[], at = 0, scope = ''): ClaudeCodeStreamEntry[] {
  let provider = 0;
  return pieces.map((piece) => {
    const entry = { id: piece.value === undefined ? `${scope}provider:${provider++}` : `${scope}value:${piece.value}`, at, text: piece.text };
    at += piece.text.length;
    return entry;
  });
}

const unguardedData = createClaudeCodeDataProjector({
  fitted: (text) => text.text, raw: (text) => text, republish: (value) => value, unfitted: () => undefined,
});

/** A draft converted for publication with the current guard: fitted text kept with its spans, any other text settled as raw. */
export function claudeCodePublication<Value>(value: ClaudeCodeDraft<Value>): Value {
  return (storage.getStore()?.replaceData(value, 'published') ?? unguardedData.data(value, 'published')) as Value;
}

/** One published field's text, with the current guard. */
export function claudeCodePublishedField(value: string | ClaudeCodeFitted, field: string | undefined): string {
  return storage.getStore()?.replaceField(value, field) ?? unguardedData.field(value, field);
}

/**
 * A structure the provider kit builds from published text (`build` converts its drafts with `claudeCodePublication`): published
 * output from then on, built again (by `rebuild`, which must not throw) at the boundary when the credential set has grown, and
 * never judged as raw text.
 */
export function claudeCodePublished<Value extends object>(build: () => Value, rebuild: () => Value = build): Value {
  const guard = storage.getStore();
  return markClaudeCodePublished(build(), { build: rebuild, owner: guard, generation: guard?.generation() ?? 0 });
}

/** A protocol value built from fitted text, converted now and marked as published output (it is never spread into another). */
export function claudeCodePublishedValue<Value extends object>(draft: ClaudeCodeDraft<Value>): Value {
  return claudeCodePublished(() => claudeCodePublication<Value>(draft));
}

/** An optional machine identifier, verbatim; undefined when it equals a protected value as a whole. */
export function claudeCodeOptionalId(value: string): string | undefined {
  return storage.getStore()?.protects(value) ? undefined : value;
}

/** Published once where `claudeCodeOptionalId` left an identifier out. */
export const CLAUDE_CODE_IDENTIFIER_REFUSED = Object.freeze({ type: 'runtime.warning', payload: Object.freeze({
  code: 'claude_code_identifier_refused', message: claudeCodeProviderFitted('An optional Claude Code identifier equal to a private credential was left out.') }) } as const);

export interface ClaudeCodeGuardOptions {
  /** A guard even without a value yet (an instance whose configuration files may still name one). */
  readonly always?: boolean;
  /** A raw string reached a published text field: reported once per field, content-free. */
  readonly onUnfitted?: (field: string) => void;
}

/**
 * One guard per instance over exactly the values the provider hands Claude Code (see environment.ts) and those Claude Code reads
 * from its own configuration files (configuredCredentials.ts), which it learns. Without any value there is no guard, unless `always`.
 */
export function createClaudeCodeCredentialGuard(credentials: readonly ClaudeCodeLearnedValue[], options: ClaudeCodeGuardOptions = {}): ClaudeCodeCredentialGuard | undefined {
  const entries = credentials.flatMap((entry) => claudeCodeProtectionForms(entry));
  const values = new Set(entries.map(claudeCodeLearnedText));
  if (values.size === 0 && !options.always) return undefined;

  const byteString = (value: string) => Buffer.from(value, 'utf8').toString('latin1');
  const strings = createClaudeCodeRedactor(entries);
  const bytes = createClaudeCodeRedactor(credentials.flatMap((entry) => claudeCodeProtectionForms(entry, byteString)));
  let generation = 0;
  const reported = new Set<string>();
  const redact = (text: string) => strings.redactValue(text);
  const redactChunk = (text: string) => strings.redact(text);
  /** Published text fitted back into `length` when a replacement grew it, canonical text kept canonical. */
  const within = (parts: readonly ClaudeCodePublishedPart[], text: string) =>
    fitClaudeCodePublished(parts as unknown as ClaudeCodePublishedText, text.length, text === text.trim() ? 'both' : 'none').fitted.text;
  const settled = (piece: string, kind: 'value' | 'whole') => strings.settle(piece, kind)
    .map((segment): ClaudeCodePublishedPart => ({ text: segment.text, kind: segment.placeholder ? 'placeholder' : 'text' }));

  /** Fitted text: whole credentials replaced in each run of text between its atomic spans, never into or across one. */
  function fittedText(fitted: ClaudeCodeFitted): string {
    const parts: ClaudeCodePublishedPart[] = [];
    let run = '';
    for (const part of [...fitted.parts, undefined]) {
      if (part?.kind === 'text') { run += part.text; continue; }
      if (run) parts.push(...settled(run, 'whole'));
      run = '';
      if (part) parts.push(part);
    }
    return parts.map((part) => part.text).join('') === fitted.text ? fitted.text : within(parts, fitted.text);
  }
  /** A raw string: one whole native value with every D56 rule; a published field stays within its own length. */
  function rawText(text: string, bounded: boolean): string {
    const parts = settled(text, 'value');
    if (!bounded) return parts.map((part) => part.text).join('');
    return parts.map((part) => part.text).join('') === text ? text : within(parts, text);
  }

  const projector = createClaudeCodeDataProjector({
    fitted: fittedText,
    raw: rawText,
    republish: (value, mark) => (mark.owner === guard && mark.generation === generation ? value
      : markClaudeCodePublished(storage.run(guard, mark.build), { build: mark.build, owner: guard, generation })),
    unfitted: (field) => {
      if (reported.has(field)) return;
      reported.add(field);
      options.onUnfitted?.(field);
    },
  });
  const guard: ClaudeCodeCredentialGuard = {
    redact, redactChunk, replaceData: projector.data, replaceField: projector.field,
    holds: (value) => guard.replaceData(value) !== value,
    protectError: (error) => protectError(error),
    settle: (text) => strings.settle(text, 'value'),
    settleRange: (text, from, to) => strings.settleRange(text, from, to),
    stream: () => strings.stream(),
    protects: (value) => values.has(value),
    generation: () => generation,
    learn(learned) {
      const added = learned.flatMap((entry) => claudeCodeProtectionForms(entry));
      if (!strings.learn(added)) return;
      for (const entry of added) values.add(claudeCodeLearnedText(entry));
      bytes.learn(learned.flatMap((entry) => claudeCodeProtectionForms(entry, byteString)));
      generation += 1;
    },
    protectStderr(callback) {
      const stream = bytes.stream();
      let offset = 0;
      const push = (value: string) => { if (value) callback(Buffer.from(value, 'latin1')); };
      return {
        write: (chunk) => {
          const text = Buffer.from(chunk).toString('latin1');
          push(stream.push('stderr', offset, text));
          offset += text.length;
        },
        finish: () => push(stream.settle()),
      };
    },
  };

  /** Own properties, enumerable or not (`cause`, an aggregate's `errors`), nested errors included; cycles are visited once. */
  function errorLeaks(error: unknown, seen: Set<unknown>): boolean {
    if (!(error instanceof Error)) return guard.holds(error);
    if (seen.has(error)) return false;
    seen.add(error);
    return guard.holds(error.name) || Reflect.ownKeys(error).some((key) => {
      if (typeof key === 'string' && CLAUDE_CODE_REPORT_VALUES.has(key)) return false;
      const entry = (Object.getOwnPropertyDescriptor(error, key) as PropertyDescriptor).value as unknown;
      return entry instanceof Error || Array.isArray(entry) ? [entry].flat().some((item) => errorLeaks(item, seen))
        : guard.replaceData(entry, 'report') !== entry;
    });
  }

  function protectError(error: unknown, copies = new Map<unknown, unknown>()): unknown {
    if (copies.has(error)) return copies.get(error);
    if (error instanceof AgentProviderSessionCleanupError) {
      if (!error.errors.some((entry) => errorLeaks(entry, new Set()))) return error;
      return new AgentProviderSessionCleanupError({
        providerKey: error.providerKey,
        errors: error.errors.map((entry) => protectError(entry, copies)),
        retryCleanup: () => error.retryCleanup().catch((failure: unknown) => { throw protectError(failure); }),
      });
    }
    if (!(error instanceof Error)) return guard.replaceData(error, 'report');
    if (!errorLeaks(error, new Set())) return error;
    const safe = new ClaudeCodePrivateCredentialError(rawText(error.message, false));
    copies.set(error, safe);
    safe.name = rawText(error.name, false);
    const nested = (entry: unknown): unknown => entry instanceof Error ? protectError(entry, copies)
      : Array.isArray(entry) && entry.some((item) => item instanceof Error) ? entry.map(nested) : guard.replaceData(entry, 'report');
    for (const key of Reflect.ownKeys(error)) {
      if (key === 'message' || key === 'name') continue;
      const descriptor = Object.getOwnPropertyDescriptor(error, key) as PropertyDescriptor;
      if (!('value' in descriptor)) continue;
      const kept = typeof key === 'string' && CLAUDE_CODE_REPORT_VALUES.has(key);
      const value = kept ? descriptor.value as unknown : key === 'stack' && typeof descriptor.value === 'string' ? redact(descriptor.value) : nested(descriptor.value);
      Object.defineProperty(safe, key, { value, enumerable: descriptor.enumerable === true, writable: true, configurable: true });
    }
    return safe;
  }

  return guard;
}
