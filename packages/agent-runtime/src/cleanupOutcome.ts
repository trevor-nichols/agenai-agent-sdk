// ------------------------------------------------------------------------------------------------
//                cleanupOutcome.ts - What a close or a disposal reports when it returns by its deadline with work still owed - Dependencies: contractErrors
// ------------------------------------------------------------------------------------------------

import type { AgentProviderKey } from "@agen-ai/agent-protocol";
import { throwAgentProviderContractError } from "./contractErrors.js";
import { hasExactOwnKeys } from "./internal/objectShape.js";

/**
 * A close or a disposal that returned by its deadline with cleanup still owed: that work goes on, owned and observed,
 * and a later call of the same close or disposal drives it again until it completes.
 */
export interface AgentCleanupOwed {
  readonly kind: "cleanup_owed";
  /** The owed work, as the provider names it. */
  readonly owed: readonly string[];
}

/** What a close or a disposal returns: nothing once its cleanup completed, or the work it still owes. */
export type AgentCleanupOutcome = AgentCleanupOwed | undefined;

/** A cleanup helper accepts canonical outcomes and interim raw-provider receipts. */
export type AgentCleanupReceipt = AgentCleanupOutcome | void | Readonly<{ cleanup: "completed" | "owed" }>;

const OWED_ENTRIES = 64;
const OWED_ENTRY_LENGTH = 256;

/** Cleanup that had to complete, such as a failed opening's, returned with work still owed. */
export class AgentCleanupOwedError extends Error {
  readonly outcome: AgentCleanupOwed;

  constructor(outcome: AgentCleanupOwed) {
    super(`Provider cleanup is still owed: ${outcome.owed.join(", ")}.`);
    this.name = "AgentCleanupOwedError";
    this.outcome = outcome;
  }
}

/** For cleanup that must complete: work still owed fails it with `AgentCleanupOwedError`. */
export function requireAgentCleanupComplete(receipt: AgentCleanupReceipt): void {
  const outcome = normalizeCleanupReceipt(receipt);
  if (outcome) throw new AgentCleanupOwedError(outcome);
}

export function agentCleanupOwed(owed: readonly string[]): AgentCleanupOwed {
  return Object.freeze({ kind: "cleanup_owed", owed: Object.freeze([...owed]) });
}

function interimCleanupOutcome(cleanup: "completed" | "owed"): AgentCleanupOutcome {
  return cleanup === "completed" ? undefined : agentCleanupOwed(["provider cleanup"]);
}

function normalizeCleanupReceipt(receipt: AgentCleanupReceipt): AgentCleanupOutcome {
  if (receipt === undefined) return undefined;
  return "kind" in receipt ? receipt : interimCleanupOutcome(receipt.cleanup);
}

/** Every owed entry of `receipts`, in order, or nothing when none owes work. */
export function combineAgentCleanupOutcomes(receipts: readonly AgentCleanupReceipt[]): AgentCleanupOutcome {
  const outcomes = receipts.map(normalizeCleanupReceipt).filter((outcome) => outcome !== undefined);
  return outcomes.length === 0 ? undefined : agentCleanupOwed(outcomes.flatMap((outcome) => outcome.owed));
}

/** A provider's close or disposal result, validated: `undefined` (or nothing) when it completed, or the work it owes. */
export function parseAgentCleanupOutcome(providerKey: AgentProviderKey, value: unknown): AgentCleanupOutcome {
  if (value === undefined) return undefined;
  if (value !== null && typeof value === "object" && hasExactOwnKeys(value, ["cleanup"])) {
    const cleanup = Reflect.get(value, "cleanup");
    if (cleanup === "completed" || cleanup === "owed") return interimCleanupOutcome(cleanup);
  }
  const candidate = value as Partial<AgentCleanupOwed> | null;
  const owed = candidate?.owed;
  if (candidate === null || typeof candidate !== "object" || candidate.kind !== "cleanup_owed" || !Array.isArray(owed)
    || owed.length === 0 || owed.length > OWED_ENTRIES
    || !owed.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= OWED_ENTRY_LENGTH)) {
    return throwAgentProviderContractError(providerKey, "invalid_cleanup_outcome", "Provider cleanup outcome is invalid.");
  }
  return agentCleanupOwed(owed);
}
