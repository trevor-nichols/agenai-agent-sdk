// ------------------------------------------------------------------------------------------------
//                providerDriver.ts - Driver and materialized-instance SPI - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import {
  parseAgentInstanceId,
  parseAgentProviderKey,
  type AgentCapabilities,
  type AgentConfigurationCatalog,
  type AgentInstanceId,
  type AgentOperationInputCapability,
  type AgentProviderKey,
} from "@agen-ai/agent-protocol";

import type { AgentCleanupOutcome } from "./cleanupOutcome.js";
import type { MaybePromise } from "./foundation.js";
import type { AgentAccountQuotaPort } from "./accountQuota/types.js";
import type { AgentInstanceAuthenticationStatePort } from "./authentication/types.js";
import type { AgentEnvironmentDiscoveryPort } from "./environment/types.js";
import type { AgentProviderReadiness } from "./readiness.js";
import type {
  AgentProviderAdapter,
  AgentValidatedProviderAdapter,
} from "./sessions.js";

// ------------------------------------------------------------------------------------------------
//                Instance Contracts
// ------------------------------------------------------------------------------------------------

export interface AgentProviderInstanceDefinition {
  readonly providerKey: AgentProviderKey;
  readonly instanceId: AgentInstanceId;
  readonly driverConfiguration: unknown;
}

export interface AgentProviderReadinessCheckInput {
  readonly signal?: AbortSignal;
}

/** An instance read. `onProviderSettled` is the caller's observer; the provider never receives it. */
export interface AgentInstanceReadInput {
  readonly signal?: AbortSignal;
  /**
   * Called once when the provider's own read has settled, even after the read rejected for an abort or disposal. The
   * registry ignores the observer's own failures: a throw or a rejected promise never changes the read or escapes it.
   */
  readonly onProviderSettled?: () => void;
}

export interface AgentInstanceInputCapabilityReadInput extends AgentInstanceReadInput {
  readonly declared: AgentOperationInputCapability;
}

/** The harness's configuration catalog and input support before any session exists (selectable providers only). */
export interface AgentInstanceConfigurationPort {
  readonly listConfiguration: (
    input?: AgentInstanceReadInput,
  ) => MaybePromise<AgentConfigurationCatalog>;
  /** Narrows the declared `capabilities.input` to what the installed harness reports. */
  readonly readInputCapability?: (
    input: AgentInstanceInputCapabilityReadInput,
  ) => MaybePromise<AgentOperationInputCapability>;
}

export interface MaterializedAgentProviderInstance {
  readonly instanceId: AgentInstanceId;
  readonly capabilities: AgentCapabilities;
  readonly adapter: AgentProviderAdapter;
  readonly accountQuota: AgentAccountQuotaPort;
  readonly environment: AgentEnvironmentDiscoveryPort;
  readonly checkReadiness: (
    input?: AgentProviderReadinessCheckInput,
  ) => MaybePromise<AgentProviderReadiness>;
  /** Returns by the provider's own deadline: nothing once cleanup completed, or the work still owed, which a later disposal drives again. */
  readonly dispose: () => MaybePromise<AgentCleanupOutcome | void>;
  readonly configuration?: AgentInstanceConfigurationPort;
  readonly authenticationState?: AgentInstanceAuthenticationStatePort;
  /** Observe application callback failures without changing provider operation results. */
  readonly reportApplicationCallbackFailure?: import("./internal/acknowledgementObserver.js").ApplicationCallbackReporter;
}

// ------------------------------------------------------------------------------------------------
export type ValidatedMaterializedAgentProviderInstance = Omit<MaterializedAgentProviderInstance, "adapter" | "reportApplicationCallbackFailure"> & Readonly<{ adapter: AgentValidatedProviderAdapter }>;

//                Driver Contracts
// ------------------------------------------------------------------------------------------------

export interface AgentProviderDriverCreateInput<Configuration> {
  readonly instanceId: AgentInstanceId;
  readonly configuration: Configuration;
}

export interface AgentProviderDriverDefinition<Configuration> {
  readonly providerKey: AgentProviderKey;
  readonly supportsMultipleInstances: boolean;
  readonly parseConfiguration: (input: unknown) => Configuration;
  readonly validateConfiguration?: (
    input: AgentProviderDriverCreateInput<Configuration>,
  ) => void;
  readonly createInstance: (
    input: AgentProviderDriverCreateInput<Configuration>,
  ) => MaybePromise<MaterializedAgentProviderInstance>;
}

export interface AgentProviderDriver {
  readonly providerKey: AgentProviderKey;
  readonly supportsMultipleInstances: boolean;
  readonly materialize: (
    definition: AgentProviderInstanceDefinition,
  ) => MaybePromise<MaterializedAgentProviderInstance>;
}

export class AgentProviderConfigurationError extends Error {
  constructor(
    readonly providerKey: AgentProviderKey,
    options?: ErrorOptions,
  ) {
    super(
      `Agent provider configuration is invalid for ${providerKey}.`,
      options,
    );
    this.name = "AgentProviderConfigurationError";
  }
}

// ------------------------------------------------------------------------------------------------
//                Driver Definition
// ------------------------------------------------------------------------------------------------

export function defineAgentProviderDriver<Configuration>(
  definition: AgentProviderDriverDefinition<Configuration>,
): AgentProviderDriver {
  const providerKey = parseAgentProviderKey(definition.providerKey);
  return Object.freeze({
    providerKey,
    supportsMultipleInstances: definition.supportsMultipleInstances,
    materialize(instanceDefinition: AgentProviderInstanceDefinition) {
      let requestedProviderKey: AgentProviderKey;
      try {
        requestedProviderKey = parseAgentProviderKey(
          instanceDefinition.providerKey,
        );
      } catch (cause) {
        throw new AgentProviderConfigurationError(providerKey, { cause });
      }
      if (requestedProviderKey !== providerKey) {
        throw new AgentProviderConfigurationError(providerKey);
      }
      let createInput: AgentProviderDriverCreateInput<Configuration>;
      try {
        createInput = {
          instanceId: parseAgentInstanceId(instanceDefinition.instanceId),
          configuration: definition.parseConfiguration(
            instanceDefinition.driverConfiguration,
          ),
        };
        definition.validateConfiguration?.(createInput);
      } catch (cause) {
        throw new AgentProviderConfigurationError(providerKey, { cause });
      }
      return definition.createInstance(createInput);
    },
  });
}
