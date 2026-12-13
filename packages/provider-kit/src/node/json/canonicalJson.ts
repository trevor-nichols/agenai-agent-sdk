// ------------------------------------------------------------------------------------------------
//                canonicalJson.ts - Deterministic runtime JSON helpers - Dependencies: Node crypto
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

// ------------------------------------------------------------------------------------------------
//                Canonical Serialization
// ------------------------------------------------------------------------------------------------

export function serializeCanonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(serializeCanonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Readonly<Record<string, unknown>>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => (
        `${JSON.stringify(key)}:${serializeCanonicalJson(entry)}`
      ))
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function canonicalJsonSha256(value: unknown): string {
  return createHash('sha256')
    .update(serializeCanonicalJson(value), 'utf8')
    .digest('hex');
}

export function hasExactObjectKeys(
  value: object,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const required = [...expected].sort();
  return actual.length === required.length
    && actual.every((key, index) => key === required[index]);
}
