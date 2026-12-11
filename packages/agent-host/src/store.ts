// ------------------------------------------------------------------------------------------------
//                store.ts - In-memory session record store - Dependencies: host errors and types
// ------------------------------------------------------------------------------------------------

import { AgentSessionStoreConflictError } from "./errors.js";
import type { AgentHostSessionRecord, AgentSessionStore } from "./types.js";

/** Keeps structured copies, as a durable store would, and applies each owner condition before it writes. */
export function createInMemoryAgentSessionStore(): AgentSessionStore {
  const records = new Map<string, AgentHostSessionRecord>();
  return Object.freeze({
    async save(record: AgentHostSessionRecord, expectedOwner: string | null) {
      if ((records.get(record.sessionId)?.owner ?? null) !== expectedOwner) {
        throw new AgentSessionStoreConflictError(record.sessionId);
      }
      records.set(record.sessionId, structuredClone(record));
    },
    async load(sessionId: string) {
      const record = records.get(sessionId);
      return record === undefined ? null : structuredClone(record);
    },
    async delete(sessionId: string, owner: string) {
      const record = records.get(sessionId);
      if (record === undefined) return;
      if (record.owner !== owner) throw new AgentSessionStoreConflictError(sessionId);
      records.delete(sessionId);
    },
  });
}
