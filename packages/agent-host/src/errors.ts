// ------------------------------------------------------------------------------------------------
//                errors.ts - Host error codes and retryable cleanup failures - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import type { AgentError } from "@agen-ai/agent-protocol";

export const AGENT_HOST_ERROR_CODES = [
  "agent_host_instance_unknown",
  "agent_host_session_unknown",
  "agent_host_session_exists",
  "agent_host_session_unsettled",
  "agent_host_session_superseded",
  "agent_host_configuration_invalid",
  "agent_host_configuration_unavailable",
  "agent_host_capacity_exceeded",
  "agent_host_turn_active",
  "agent_host_session_closed",
  "agent_host_session_expired",
  "agent_host_disposed",
  "agent_host_provider_failed",
  "agent_host_request_unsettled",
  "agent_host_store_failed",
  "agent_host_store_conflict",
  "agent_host_authentication_unsupported",
  "agent_host_authentication_flow_unsupported",
  "agent_host_authentication_in_progress",
  "agent_host_authentication_flow_unknown",
  "agent_host_authentication_input_unsupported",
  "agent_host_authentication_failed",
  "agent_host_authentication_unsettled",
] as const;

export type AgentHostErrorCode = (typeof AGENT_HOST_ERROR_CODES)[number];

/** The session store's own diagnostics, copied as strings: nothing else of the store's rejection is kept. */
export type AgentHostStoreDiagnostics = Readonly<{ name?: string; code?: string; message?: string }>;

export class AgentHostError extends Error {
  /** The provider's code, category and recovery with a host-written message, when a provider failure caused this. */
  readonly failure?: AgentError;
  /** The store's diagnostics, when the session store's rejection caused this. */
  readonly store?: AgentHostStoreDiagnostics;

  constructor(
    readonly code: AgentHostErrorCode,
    message: string,
    options: Readonly<{ failure?: AgentError; store?: AgentHostStoreDiagnostics }> = {},
  ) {
    super(message);
    this.name = "AgentHostError";
    if (options.failure !== undefined) this.failure = options.failure;
    if (options.store !== undefined) this.store = options.store;
  }
}

/** Conflicts a store constructed: the host recognizes one by this brand, never by `instanceof` or by its fields. */
const storeConflicts = new WeakSet<object>();

/** A store's refusal to write or delete a record another owner holds; the store changed nothing. */
export class AgentSessionStoreConflictError extends Error {
  constructor(readonly sessionId: string) {
    super(`Another owner holds the stored record of session ${sessionId}.`);
    this.name = "AgentSessionStoreConflictError";
    storeConflicts.add(this);
  }
}

/** Whether a store's rejection is the conflict refusal it constructed; the check reads nothing from the value. */
export const isStoreConflict = (value: unknown): boolean => typeof value === "object" && value !== null && storeConflicts.has(value);

/**
 * Errors the host itself created. A provider, store or application may throw a Proxy, a lookalike or even an instance of
 * these classes; only an error the host made through `hostError` or `cleanupError` is ever treated as the host's own.
 */
const hostErrors = new WeakSet<object>();
const hostCleanups = new WeakSet<object>();

export function hostError(code: AgentHostErrorCode, message: string,
  options?: Readonly<{ failure?: AgentError; store?: AgentHostStoreDiagnostics }>): AgentHostError {
  const error = new AgentHostError(code, message, options);
  hostErrors.add(error);
  return error;
}

/** The operation that issued each host cleanup owner: only that operation's id may be fenced by it. */
const issuers = new WeakMap<object, object>();

export function cleanupError(errors: readonly unknown[], retry: () => Promise<void>, issuer?: object): AgentHostCleanupError {
  const error = new AgentHostCleanupError(errors, retry);
  if (issuer !== undefined) issuers.set(error, issuer);
  hostCleanups.add(error);
  return error;
}

/** Whether `value` is a host cleanup owner that the operation `issuer` issued. */
export const issuedBy = (value: unknown, issuer: object): value is AgentHostCleanupError =>
  typeof value === "object" && value !== null && hostCleanups.has(value) && issuers.get(value) === issuer;

/** A cleanup owner the host created; the check reads nothing from a foreign value. */
export const isHostCleanup = (value: unknown): value is AgentHostCleanupError =>
  typeof value === "object" && value !== null && hostCleanups.has(value);

/** The code of an error the host created, `undefined` for any other value. */
export const hostCode = (value: unknown): AgentHostErrorCode | undefined =>
  typeof value === "object" && value !== null && hostErrors.has(value) ? (value as AgentHostError).code : undefined;

/** Provider cleanup that did not finish; `retryCleanup()` repeats only what remains. */
export class AgentHostCleanupError extends AggregateError {
  readonly retryCleanup: () => Promise<void>;

  constructor(errors: readonly unknown[], retry: () => Promise<void>) {
    super(errors, "Agent host cleanup remains incomplete.");
    this.name = "AgentHostCleanupError";
    let completed = false;
    let pending: Promise<void> | null = null;
    this.retryCleanup = () => {
      if (completed) return Promise.resolve();
      pending ??= Promise.resolve()
        .then(retry)
        .then(() => { completed = true; })
        .finally(() => { pending = null; });
      return pending;
    };
  }
}
