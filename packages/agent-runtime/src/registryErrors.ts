// ------------------------------------------------------------------------------------------------
//                registryErrors.ts - Registry failures, with the cleanup they leave owed and its retry - Dependencies: cleanupOutcome
// ------------------------------------------------------------------------------------------------

import type { AgentInstanceId, AgentProviderKey } from "@agen-ai/agent-protocol";

import type { AgentCleanupOutcome, AgentCleanupOwed } from "./cleanupOutcome.js";

export const AGENT_PROVIDER_REGISTRY_ERROR_CODES = [
  "invalid_driver",
  "duplicate_provider",
  "duplicate_instance",
  "provider_not_registered",
  "multiple_instances_unsupported",
  "invalid_instance_configuration",
  "instance_materialization_failed",
  "instance_contract_mismatch",
  "instance_not_found",
  "instance_disposed",
  "instance_cleanup_failed",
  "registry_disposed",
] as const;

export type AgentProviderRegistryErrorCode =
  (typeof AGENT_PROVIDER_REGISTRY_ERROR_CODES)[number];

export interface AgentProviderRegistryErrorInput {
  readonly code: AgentProviderRegistryErrorCode;
  readonly message: string;
  readonly providerKey?: AgentProviderKey;
  readonly instanceId?: AgentInstanceId;
  readonly cleanupFailureInstanceIds?: readonly AgentInstanceId[];
  readonly cleanupOutcome?: AgentCleanupOwed;
  readonly retryCleanup?: () => Promise<AgentCleanupOutcome>;
  readonly cause?: unknown;
}

export class AgentProviderRegistryError extends Error {
  readonly code: AgentProviderRegistryErrorCode;
  readonly providerKey?: AgentProviderKey;
  readonly instanceId?: AgentInstanceId;
  readonly cleanupFailureInstanceIds: readonly AgentInstanceId[];
  /** The work the instances' disposals still owe, each entry prefixed by its instance ID. */
  readonly cleanupOutcome?: AgentCleanupOwed;
  /** Drives every instance's disposal that failed or still owes work again; present whenever any does. */
  readonly retryCleanup?: () => Promise<AgentCleanupOutcome>;

  constructor(input: AgentProviderRegistryErrorInput) {
    super(
      input.message,
      input.cause === undefined ? undefined : { cause: input.cause },
    );
    this.name = "AgentProviderRegistryError";
    this.code = input.code;
    this.providerKey = input.providerKey;
    this.instanceId = input.instanceId;
    this.cleanupFailureInstanceIds = Object.freeze([
      ...(input.cleanupFailureInstanceIds ?? []),
    ]);
    if (input.cleanupOutcome !== undefined) this.cleanupOutcome = input.cleanupOutcome;
    if (input.retryCleanup !== undefined) this.retryCleanup = input.retryCleanup;
  }
}

/**
 * A registry failure that left instance cleanup unfinished: a construction whose rollback could not complete every
 * instance's disposal, or a disposal in which an instance's failed. Retain it: `retryCleanup()` drives those disposals
 * again, resolving to the work still owed, or rejecting with a new cleanup error, with its own retry, while one fails.
 */
export class AgentProviderRegistryCleanupError extends AgentProviderRegistryError {
  declare readonly retryCleanup: () => Promise<AgentCleanupOutcome>;

  constructor(input: AgentProviderRegistryErrorInput & { readonly retryCleanup: () => Promise<AgentCleanupOutcome> }) {
    super(input);
    this.name = "AgentProviderRegistryCleanupError";
  }
}
