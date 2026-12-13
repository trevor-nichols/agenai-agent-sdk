// ------------------------------------------------------------------------------------------------
//                display.ts - Credential projection and Cursor display text
// ------------------------------------------------------------------------------------------------

import { createHmac, randomBytes } from 'node:crypto';
import type { createCursorCredentialGuard } from './credentials.js';
import { createCursorTextView, cursorPolicyProjection, cursorPublishedText,
  fitCursorText, joinCursorText, recheckCursorText, settleCursorFields, settleCursorRange,
  type CursorFieldBounds, type CursorPublishedText, type CursorTextView } from './textGuard.js';
import { CURSOR_PROVIDER_KEY } from '../index.js';
import { observeCursorApplication } from './rejections.js';
import type { CursorProviderOptions } from './options.js';

export type CursorDisplayPart = { raw: string } | { projected: CursorPublishedText };
type NativeRange = Readonly<{ from: number; to: number; retainPartialMask?: boolean }>;
type CursorDisplayField = {
  part(): CursorDisplayPart | undefined;
  fit(bounds?: CursorFieldBounds): CursorPublishedText | undefined;
  read(bounds?: CursorFieldBounds): string | undefined;
};

export function createCursorDisplay(guard: ReturnType<typeof createCursorCredentialGuard>, options: CursorProviderOptions, reportFailure: () => void = () => {}) {
  const identityKey = randomBytes(32);
  function localId(scope: string, key: string): string {
    return `cursor-${scope}-${createHmac('sha256', identityKey).update(scope).update('\0').update(key).digest('hex').slice(0, 32)}`;
  }

  function project(field: string, safe: string): string | undefined {
    const policy = options.displayPolicy;
    if (!policy) return safe;
    const projected = observeCursorApplication(() => policy(safe, { field, kind: 'display', providerKey: CURSOR_PROVIDER_KEY }), reportFailure);
    return typeof projected === 'string' ? projected : undefined;
  }

  function recheck(value: CursorPublishedText) {
    return recheckCursorText(guard.snapshot(), value);
  }

  function derived(published: CursorPublishedText, bounds: CursorFieldBounds = {}) {
    return fitCursorText(recheck(published), bounds);
  }

  function release(field: string, safe: CursorPublishedText) {
    const projected = safe.text ? project(field, safe.text) : undefined;
    if (projected === undefined) return cursorPublishedText('');
    return projected === safe.text ? recheck(safe) : cursorPolicyProjection(recheck(cursorPublishedText(projected)));
  }

  function settled(value: string, range?: NativeRange) {
    const credentials = guard.snapshot();
    return range === undefined ? settleCursorFields(credentials, [value])
      : settleCursorRange(credentials, value, range.from, range.to, range.retainPartialMask);
  }

  function nativeField(value: unknown, bounds?: CursorFieldBounds, range?: NativeRange): CursorPublishedText | undefined {
    const text = typeof value === 'string' ? settled(value, range) : undefined;
    return text === undefined ? undefined : fitCursorText(text, bounds);
  }

  function unchangedNativeValue(value: unknown): CursorPublishedText | undefined {
    const fitted = nativeField(value);
    return fitted?.text === value && fitted?.spans.length === 0 ? fitted : undefined;
  }

  function memo(field: string, value: unknown, range?: NativeRange): CursorDisplayField | undefined {
    if (typeof value !== 'string') return undefined;
    const raw = value;
    let native: { credentials: ReturnType<typeof guard.snapshot>; text: CursorPublishedText | undefined } | undefined;
    let policy: { input: CursorPublishedText; output: string | undefined } | undefined;
    function settle() {
      const credentials = guard.snapshot();
      if (native?.credentials !== credentials) native = { credentials, text: settled(raw, range) };
      return native.text;
    }
    function part(): CursorDisplayPart | undefined {
      if (!options.displayPolicy) return range === undefined ? { raw } : fittedRange();
      if (!policy) {
        const input = settle();
        if (input === undefined) return undefined;
        policy = { input, output: project(field, input.text) };
      }
      if (policy.output === undefined) return undefined;
      if (policy.output === policy.input.text) return range === undefined ? { raw } : fittedRange();
      const checked = recheck(cursorPublishedText(policy.output));
      return { projected: cursorPolicyProjection(checked) };
    }
    function fittedRange(): CursorDisplayPart | undefined {
      const projected = settle();
      return projected === undefined ? undefined : { projected };
    }
    function fit(bounds?: CursorFieldBounds): CursorPublishedText | undefined {
      const source = part();
      if (source === undefined) return undefined;
      const settled = 'raw' in source ? settle() : source.projected;
      if (settled === undefined) return undefined;
      const result = fitCursorText(settled, bounds);
      return 'projected' in source && settled.text && !result.text ? undefined : result;
    }
    return {
      part,
      fit,
      read(bounds?: CursorFieldBounds) { return fit(bounds)?.text; },
    };
  }

  function compose(parts: readonly CursorDisplayPart[], bounds: CursorFieldBounds) {
    const credentials = guard.snapshot();
    const settled = parts.every((part) => 'raw' in part)
      ? settleCursorFields(credentials, parts.map((part) => part.raw), '\n')
      : recheck(joinCursorText(parts.map((part) => 'raw' in part
        ? settleCursorFields(credentials, [part.raw]) : part.projected), '\n'));
    return fitCursorText(settled, bounds);
  }

  return {
    unchangedNativeValue,
    nativeField,
    onCredentialLearned: guard.onCredentialLearned,
    schemeTokens: () => guard.snapshot().tokens,
    derived,
    view<Owner>(native = false): CursorTextView<Owner> { return createCursorTextView<Owner>(guard.snapshot, native); },
    release,
    memo,
    compose,
    text(field: string, value: unknown, bounds?: CursorFieldBounds): string | undefined {
      return memo(field, value)?.read({ limit: 4_000, ...bounds });
    },
    localId,
    isProtectedIdentifier(value: string) { return guard.snapshot().secrets.includes(value); },
  };
}

export type CursorDisplay = ReturnType<typeof createCursorDisplay>;
