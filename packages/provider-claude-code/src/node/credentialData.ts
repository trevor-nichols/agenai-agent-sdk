// ------------------------------------------------------------------------------------------------
//                credentialData.ts - What a value becomes at a public boundary (checklist 6)
// ------------------------------------------------------------------------------------------------
// Text the provider publishes travels as `ClaudeCodeFitted` (fit.ts), its atomic spans with it, until a
// public boundary converts it. A structure the provider kit builds from published text (an event, a
// readiness result, a select field) is published output, marked by its own identity, and is rebuilt,
// never re-judged, when the credential set has grown since. Any other string in a text-bearing field
// is raw, whatever it equals: it is settled whole and reported, because every native string should
// have reached publication through the fitter. Protocol values and field names are never altered.

import { isClaudeCodeFitted, type ClaudeCodeFitted } from './fit.js';

/** A value whose free-text strings may still be fitted text, converted only at a public boundary. */
export type ClaudeCodeDraft<T> = T extends string ? (string extends T ? T | ClaudeCodeFitted : T)
  : T extends (...args: never[]) => unknown ? T
    : T extends readonly (infer Entry)[] ? readonly ClaudeCodeDraft<Entry>[]
      : T extends object ? { readonly [Key in keyof T]: ClaudeCodeDraft<T[Key]> }
        : T;

/**
 * The protocol's text-bearing fields. In a published output the backstops rewrite only these: everything else is
 * a protocol value (item kinds, statuses, enum members, reason and warning codes, field names, ids the protocol validates by shape,
 * the application's own session and turn ids) and is never altered.
 */
export const CLAUDE_CODE_TEXT_FIELDS: ReadonlySet<string> = new Set([
  'title', 'label', 'description', 'summary', 'message', 'text', 'delta', 'prompt', 'explanation', 'feedback', 'markdown', 'objective',
  'progress', 'path', 'workingPath', 'name', 'displayName', 'planLabel', 'accountLabel', 'confirmLabel', 'outputText', 'report', 'target', 'url',
  'commandSummary', 'actionSummary', 'querySummary', 'toolName', 'serverName',
]);
/** Fields of the provider's own reports (errors, diagnostics) that hold protocol values, never native text. */
export const CLAUDE_CODE_REPORT_VALUES: ReadonlySet<string> = new Set(['code', 'reasonCode', 'category', 'kind', 'type', 'status', 'signal',
  'operation', 'component', 'providerKey']);

/** `native`: raw native data; `published`: outputs and port results; `report`: errors and diagnostics. */
export type ClaudeCodeDataMode = 'native' | 'published' | 'report';

/** A published structure's own way to be built again, under the credential set it was built with. */
export interface ClaudeCodePublishedMark {
  readonly build: () => object;
  readonly owner: object | undefined;
  readonly generation: number;
}

// One per process, whichever copy of this module (source or build) marked the structure; keyed by identity, never by content.
const PUBLISHED = ((globalThis as Record<symbol, unknown>)[Symbol.for('agen-ai.provider-claude-code.published')] ??= new WeakMap()) as
  WeakMap<object, ClaudeCodePublishedMark>;

export function markClaudeCodePublished<Value extends object>(value: Value, mark: ClaudeCodePublishedMark): Value {
  PUBLISHED.set(value, mark);
  return value;
}

export const claudeCodePublishedMark = (value: object): ClaudeCodePublishedMark | undefined => PUBLISHED.get(value);

export interface ClaudeCodeDataRules {
  /** Fitted text with the current set's whole credentials between its spans, kept within its own length. */
  readonly fitted: (text: ClaudeCodeFitted) => string;
  /** A raw string as one whole native value: `bounded` keeps it within its own length (a published field). */
  readonly raw: (text: string, bounded: boolean) => string;
  /** A published structure: itself, or built again when the set grew since. */
  readonly republish: (value: object, mark: ClaudeCodePublishedMark) => object;
  /** A raw string reached a published text field (a gap in construction). */
  readonly unfitted: (field: string) => void;
}

function plain(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null || Array.isArray(value);
}

/**
 * Nested values converted for a boundary (`data`), or one string or fitted text at `field` (`field`, undefined for a bare value);
 * field names never change, and unchanged values keep their identity.
 */
export function createClaudeCodeDataProjector(rules: ClaudeCodeDataRules) {
  function text(entry: string, field: string | undefined, mode: ClaudeCodeDataMode): string {
    if (mode === 'published') {
      if (field !== undefined && !CLAUDE_CODE_TEXT_FIELDS.has(field)) return entry;
      if (field !== undefined) rules.unfitted(field);
      return rules.raw(entry, true);
    }
    if (mode === 'report' && field !== undefined && CLAUDE_CODE_REPORT_VALUES.has(field)) return entry;
    return rules.raw(entry, false);
  }
  const field = (entry: string | ClaudeCodeFitted, name: string | undefined, mode: ClaudeCodeDataMode = 'published'): string =>
    (typeof entry === 'string' ? text(entry, name, mode) : rules.fitted(entry));
  const data = function replaceData<Value>(value: Value, mode: ClaudeCodeDataMode = 'native'): Value {
    const seen = new Map<object, unknown>();
    function project(entry: unknown, field: string | undefined): unknown {
      if (typeof entry === 'string') return text(entry, field, mode);
      if (isClaudeCodeFitted(entry)) return rules.fitted(entry);
      if (entry === null || typeof entry !== 'object' || ArrayBuffer.isView(entry)) return entry;
      const mark = claudeCodePublishedMark(entry);
      if (mark) return rules.republish(entry, mark);
      if (!plain(entry)) return entry;
      // A `content.delta` carries stream text only (turn/publication.ts), which its public stream settled across the stream.
      if (mode === 'published' && (entry as { type?: unknown }).type === 'content.delta') return entry;
      if (seen.has(entry)) return seen.get(entry);
      seen.set(entry, entry);
      let changed = false;
      const next = Array.isArray(entry)
        ? entry.map((item) => { const projected = project(item, field); changed ||= projected !== item; return projected; })
        : Object.fromEntries(Object.entries(entry).map(([key, item]) => {
          const projected = project(item, key);
          changed ||= projected !== item;
          return [key, projected];
        }));
      const result = changed ? (Object.isFrozen(entry) ? Object.freeze(next) : next) : entry;
      seen.set(entry, result);
      return result;
    }
    return project(value, undefined) as Value;
  };
  return Object.freeze({ data, field });
}
