// ------------------------------------------------------------------------------------------------
//                failures.ts - The one boundary where provider failures become host failures - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type { AgentError } from "@agen-ai/agent-protocol";
import { AgentProviderContractError, AgentProviderRegistryError } from "@agen-ai/agent-runtime";

import { AgentHostError, hostError, type AgentHostErrorCode } from "./errors.js";
import { inspect, isInstance, readString, copyFailure } from "./inspection.js";

const UNKNOWN_RECOVERY = Object.freeze({ kind: "unknown" as const });
const NO_RECOVERY = Object.freeze({ kind: "none" as const });

type Source = Pick<AgentError, "category" | "code" | "recovery">;

/** The provider's own error metadata, found on the error or along its `cause` chain, copied through guarded reads only. */
function providerError(error: unknown, depth = 0): Source | undefined {
  if (isInstance(error, AgentHostError)) return copyFailure(inspect(() => error.failure, undefined));
  const contractCode = isInstance(error, AgentProviderContractError) ? readString(error, "code") : undefined;
  if (contractCode !== undefined) return Object.freeze({ category: "protocol", code: contractCode, recovery: NO_RECOVERY });
  const own = copyFailure(inspect(() => error !== null && typeof error === "object" && "agentError" in error ? error.agentError : error, undefined));
  if (own !== undefined) return own;
  const cause = isInstance(error, Error) ? inspect(() => error.cause, undefined) : undefined;
  if (depth < 4 && cause !== undefined) return providerError(cause, depth + 1);
  const registryCode = isInstance(error, AgentProviderRegistryError) ? readString(error, "code") : undefined;
  return registryCode === undefined ? undefined : Object.freeze({ category: "provider", code: registryCode, recovery: NO_RECOVERY });
}

/** Keeps the provider's code, category and recovery; its message, cause and context are harness text and never pass. */
export function publicFailure(error: unknown, message: string): AgentError {
  const source = inspect(() => providerError(error), undefined);
  return Object.freeze({
    category: source?.category ?? "provider",
    code: source?.code ?? "agent_host_provider_failure",
    message,
    recovery: source?.recovery ?? UNKNOWN_RECOVERY,
  });
}

/**
 * Abort reasons the host itself created and handed the provider, each with the code and message it gave it. A provider can
 * attach anything to a reason it holds, so a provider ending on one gets a fresh error from this snapshot, never the reason.
 */
const issued = new WeakMap<object, Readonly<{ code: AgentHostErrorCode; message: string }>>();

export function issuedReason(error: AgentHostError): AgentHostError {
  issued.set(error, Object.freeze({ code: error.code, message: error.message }));
  return error;
}

/**
 * A provider failure, thrown or in a receipt, as a fresh host error that carries no provider text. A provider may throw
 * the host's own error class, so no value from the provider passes unchanged, only its code, category and recovery; an
 * abort reason the host gave it becomes a fresh copy of that reason. It never throws, so a native call's owner always
 * reaches its fence.
 */
export function providerFailure(error: unknown, message: string, code: AgentHostErrorCode = "agent_host_provider_failed"): AgentHostError {
  const trusted = typeof error === "object" && error !== null ? issued.get(error) : undefined;
  if (trusted !== undefined) return hostError(trusted.code, trusted.message);
  return hostError(code, message, { failure: publicFailure(error, message) });
}

/** Every native call goes through here, so only host errors and the application's own errors leave the host. */
export async function fromProvider<Value>(
  message: string,
  operation: () => Value | Promise<Value>,
  code: AgentHostErrorCode = "agent_host_provider_failed",
): Promise<Value> {
  try {
    return await operation();
  } catch (error) {
    throw providerFailure(error, message, code);
  }
}
