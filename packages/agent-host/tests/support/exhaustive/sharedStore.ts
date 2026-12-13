// ------------------------------------------------------------------------------------------------
//                sharedStore.ts - A session record store whose writes wait on latches, acknowledgement included
// ------------------------------------------------------------------------------------------------

import { AgentSessionStoreConflictError, createInMemoryAgentSessionStore, type AgentHostSessionRecord, type AgentSessionStore } from "../../../src/index.js";
import type { Latches } from "./latches.js";
import { reached } from "./reach.js";

/** `lost`: the write committed but its acknowledgement never came back; `conflict` is the owner condition refusing it. */
export const STORE_VALUES = { save: ["ok", "conflict", "throw", "lost"], delete: ["ok", "throw", "lost"] } as const;

/**
 * The in-memory store, with every save and delete held when `held`, as a durable store's network round trip would be;
 * `writing` reports a session whose save or delete the store has not answered yet, and `conflicted` one whose write the
 * store refused as another owner's.
 */
export function latchedStore(latches: Latches, held: boolean): Readonly<{ store: AgentSessionStore; records: AgentSessionStore;
  writing: (kind: keyof typeof STORE_VALUES, sessionId: string) => boolean; conflicted: (sessionId: string) => boolean }> {
  const records = createInMemoryAgentSessionStore();
  const inFlight = new Map<string, number>();
  const conflicts = new Set<string>();
  const write = async (kind: keyof typeof STORE_VALUES, sessionId: string, apply: () => Promise<void>) => {
    reached(`store.${kind}`);
    if (!held) return apply();
    const key = `${kind}:${sessionId}`;
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
    const value = await latches.hold(kind, STORE_VALUES[kind]).finally(() => { inFlight.set(key, inFlight.get(key)! - 1); });
    if (value === "conflict") {
      conflicts.add(sessionId);
      throw new AgentSessionStoreConflictError(sessionId);
    }
    if (value === "throw") throw new Error(`The scripted ${kind} failed before it reached the store.`);
    await apply();
    if (value === "lost") throw new Error(`The scripted ${kind}'s acknowledgement was lost.`);
  };
  return Object.freeze({ records, conflicted: (sessionId: string) => conflicts.has(sessionId), writing: (kind: keyof typeof STORE_VALUES, sessionId: string) => (inFlight.get(`${kind}:${sessionId}`) ?? 0) > 0, store: Object.freeze({
    save: (record: AgentHostSessionRecord, expectedOwner: string | null) => write("save", record.sessionId, () => records.save(record, expectedOwner)),
    load: (sessionId: string) => {
      reached("store.load");
      return records.load(sessionId);
    },
    delete: (sessionId: string, owner: string) => write("delete", sessionId, () => records.delete(sessionId, owner)),
  }) });
}
