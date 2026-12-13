// ------------------------------------------------------------------------------------------------
//                inspection.ts - The one guarded reader of values a provider, store or application supplied - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import { safeParseAgentError, type AgentError } from "@agen-ai/agent-protocol";

/**
 * Reads a value the host did not create (a thrown value, a rejection, metadata, a record), whose every property read,
 * `in` check and `instanceof` may throw (getters, Proxy traps); a read that throws gives `fallback`.
 */
export function inspect<Value>(read: () => Value, fallback: Value): Value {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** `instanceof` against a foreign value: `false` when the check itself throws. */
export const isInstance = <Type>(value: unknown, type: abstract new (...args: never[]) => Type): value is Type =>
  inspect(() => value instanceof type, false);

/** A string property of a foreign value, or `undefined` when it is absent, not a string or throws. */
export const readString = (value: unknown, key: string): string | undefined =>
  inspect(() => {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
    const read: unknown = (value as Record<string, unknown>)[key];
    return typeof read === "string" ? read : undefined;
  }, undefined);

/** The code, category and recovery of foreign error metadata, validated into a fresh frozen copy, or `undefined`. */
export function copyFailure(candidate: unknown): Pick<AgentError, "category" | "code" | "recovery"> | undefined {
  return inspect(() => {
    const parsed = safeParseAgentError(candidate);
    if (!parsed.success) return undefined;
    const { category, code, recovery } = parsed.data;
    return Object.freeze({ category, code, recovery: Object.freeze({ ...recovery }) });
  }, undefined);
}
