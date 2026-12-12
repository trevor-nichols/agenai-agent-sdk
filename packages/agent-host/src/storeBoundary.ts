// ------------------------------------------------------------------------------------------------
//                storeBoundary.ts - The application's session store behind the host's guarded reads - Dependencies: host errors
// ------------------------------------------------------------------------------------------------

import { hostError, isStoreConflict, type AgentHostStoreDiagnostics } from "./errors.js";
import { inspect } from "./inspection.js";
import type { AgentHostSessionRecord, AgentSessionStore } from "./types.js";

const unreadable = (what: string) => hostError("agent_host_store_failed", `The session store ${what} a value the host cannot inspect.`);

const text = (value: unknown) => typeof value === "string" ? value : undefined;

/**
 * The store's diagnostic strings, all read inside one guard: a rejection any part of whose inspection throws gives none, so
 * an opaque value contributes no text; a string rejection is its own message.
 */
function diagnostics(error: unknown): AgentHostStoreDiagnostics {
  const copied = typeof error === "string" ? { message: error } : inspect(() => {
    if (error === null || typeof error !== "object") return {};
    Object.getPrototypeOf(error);
    const fields = error as Record<string, unknown>;
    return { name: text(fields.name), code: text(fields.code), message: text(fields.message) };
  }, {});
  return Object.freeze(Object.fromEntries(Object.entries(copied).filter(([, value]) => value !== undefined)));
}

/**
 * Every store rejection becomes a host error that holds only copies of the store's diagnostic strings: no store-supplied
 * object, cause chain or callable reaches the host's control flow or the application. The store's own conflict refusal,
 * recognized by its brand, is `agent_host_store_conflict`; anything else is `agent_host_store_failed`.
 */
const storeFailure = (error: unknown) => isStoreConflict(error)
  ? hostError("agent_host_store_conflict", "Another owner holds the stored record.", { store: diagnostics(error) })
  : hostError("agent_host_store_failed", "The session store failed.", { store: diagnostics(error) });

/** A loaded record as a host-owned copy: records are JSON, so a JSON round trip copies one exactly, or fails as the store's. */
function copyRecord(value: unknown): AgentHostSessionRecord | null {
  if (value === null || value === undefined) return null;
  const copy = inspect((): unknown => JSON.parse(JSON.stringify(value)), undefined);
  const fields = copy !== null && typeof copy === "object" ? copy as Partial<Record<keyof AgentHostSessionRecord, unknown>> : undefined;
  if (typeof fields?.sessionId !== "string" || typeof fields.owner !== "string") throw unreadable("returned");
  return Object.freeze(fields as AgentHostSessionRecord);
}

/** Every store call the host makes goes through here, so the host never reads a store's value before guarding it. */
export function guardStore(store: AgentSessionStore): AgentSessionStore {
  const call = async <Value>(operation: () => Promise<Value>): Promise<Value> => {
    try {
      return await operation();
    } catch (error) {
      throw storeFailure(error);
    }
  };
  return Object.freeze({
    load: (sessionId: string) => call(async () => copyRecord(await store.load(sessionId))),
    save: (record: AgentHostSessionRecord, expectedOwner: string | null) => call(() => store.save(record, expectedOwner)),
    delete: (sessionId: string, owner: string) => call(() => store.delete(sessionId, owner)),
  });
}
