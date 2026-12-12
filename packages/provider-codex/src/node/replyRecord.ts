// ------------------------------------------------------------------------------------------------
//                replyRecord.ts - Reply objects keyed by Codex's own names - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import type { CodexJsonObject, CodexJsonValue } from './protocol.js';

/**
 * Every key is an own property, so a question id or form property named `__proto__` or `constructor`
 * reaches Codex like any other; ordinary assignment would set the object's prototype instead.
 */
export function codexReplyRecord(entries: Iterable<readonly [string, CodexJsonValue]>): CodexJsonObject {
  const record: Record<string, CodexJsonValue> = {};
  for (const [key, value] of entries) {
    Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return record;
}
