// ------------------------------------------------------------------------------------------------
//                credentialAssertions.ts - Observe public values without printing fixture credentials
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { object } from './nativeCorpus.js';

export const privateKey = 'fixture-private-key';
export const policies = ['default', 'identity', 'non-idempotent'] as const;

export function safe(value: unknown, context: string): void {
  const checked = new WeakSet<object>();
  const inspect = (entry: unknown) => {
    if (typeof entry === 'string') assert.ok(!entry.includes(privateKey), `credential reached ${context}`);
    else if (entry instanceof Uint8Array) inspect(Buffer.from(entry).toString('utf8'));
    else if (entry && typeof entry === 'object' && !checked.has(entry)) {
      checked.add(entry);
      for (const key of Object.getOwnPropertyNames(entry)) {
        inspect(key);
        const descriptor = Object.getOwnPropertyDescriptor(entry, key);
        if (descriptor && 'value' in descriptor) inspect(descriptor.value);
      }
    }
  };
  inspect(value);
}


export const ordinaryValue = 'plain-recorded-text';
const placeholder = '[REDACTED]';
const generated = /^(?:grok-(?!private-)[\w-]+-[0-9a-f]{24}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|grok-(?:usage|materialization):[\w:-]+)$/u;
const referenceKeys = new Set(['conversationId', 'itemId', 'requestId', 'providerRequestKey', 'toolCallId', 'optionId', 'promptId', 'turnId']);

export function credentialProjection<T>(value: T, cwd: string, marker: string) {
  const identities = new Map<string, string>();
  const visit = (entry: unknown, path: readonly (string | number)[]): unknown => {
    const key = String(path.at(-1));
    if (typeof entry === 'string') {
      if (key === 'optionId' && path.at(-3) === 'options') return `menu-position:${path.at(-2)}`;
      if (/^\/?grok-private-[\w-]+-[0-9a-f]{24}$/u.test(entry)
        || (referenceKeys.has(key) || key === 'path' && path.includes('target')) && entry.includes(marker)) return '<private reference>';
      if (key === 'historyAnchor' || key === 'contentId' && /^[0-9a-f]{64}$/u.test(entry) || generated.test(entry)) {
        if (!identities.has(entry)) identities.set(entry, `<identity-${identities.size}>`);
        return identities.get(entry);
      }
      return entry.replaceAll(encodeURIComponent(cwd), '<workspace-key>').replaceAll(cwd, '<workspace>').replaceAll(marker, placeholder);
    }
    if (entry instanceof Uint8Array) return visit(Buffer.from(entry).toString('utf8'), path);
    if (entry instanceof Error) return {
      name: entry.name,
      code: (entry as { code?: unknown; reasonCode?: unknown }).code ?? (entry as { reasonCode?: unknown }).reasonCode,
    };
    if (Array.isArray(entry)) return entry.map((item, i) => visit(item, [...path, i]));
    if (entry === null || typeof entry !== 'object') return entry;
    const values = Object.fromEntries(Object.entries(entry)) as Record<string, unknown>;
    const target = object(values.target);
    const description = typeof values.description === 'string' ? values.description : '';
    if (values.kind === 'decision' && target.kind === 'workspace' && typeof target.path === 'string'
      && target.path.includes(marker) && !description.startsWith('Workspace: ')) {
      // A private target moves its display path into the description. Compare that path
      // with the ordinary target while keeping the rest of the description exact.
      values.description = [`Workspace: ${target.path}`, description].filter(Boolean).join('\n');
    }
    return Object.fromEntries(Object.entries(values).flatMap(([name, item]) => {
      // Artifact byte counts and digests are recomputed from the protected Markdown;
      // the normalized artifact bytes remain in the comparison.
      if ((['sha256', 'byteSize', 'sizeBytes'].includes(name) || name === 'value' && path.at(-1) === 'digest') && path.includes('candidate')) return [];
      if (['dataBytes', 'originalDataBytes'].includes(name) && (path.includes('evidence') || path.includes('requestContext'))) return [];
      return [[String(visit(name, [...path, '<key>'])), visit(item, [...path, name])]];
    }));
  };
  return visit(value, []);
}

export function firstDifference(expected: unknown, actual: unknown, path = 'public'): string | undefined {
  if (Object.is(expected, actual)) return undefined;
  if (expected === null || actual === null || typeof expected !== 'object' || typeof actual !== 'object') return path;
  const left = Object.entries(expected);
  const right = Object.entries(actual);
  if (left.length !== right.length) return `${path}.length`;
  for (const [key, value] of left) {
    if (!Object.hasOwn(actual, key)) return `${path}.field`;
    const mismatch = firstDifference(value, Object.getOwnPropertyDescriptor(actual, key)?.value, `${path}.${key}`);
    if (mismatch) return mismatch;
  }
  return undefined;
}
