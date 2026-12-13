// ------------------------------------------------------------------------------------------------
//                providerInstanceRegistry.ts - Driver materialization and disposal registry
// ------------------------------------------------------------------------------------------------

import {
  parseAgentInstanceId,
  parseAgentProviderKey,
  type AgentInstanceId,
  type AgentProviderKey,
} from "@agen-ai/agent-protocol";

import { agentCleanupOwed, type AgentCleanupOutcome } from "./cleanupOutcome.js";
import { enterCleanupAttempt, type AgentCleanupAttemptSlot } from "./cleanupAttempts.js";
import {
  createAgentProviderCatalogEntries,
  createAgentProviderInstanceCatalogEntries,
  type AgentProviderCatalogEntry,
  type AgentProviderInstanceCatalogEntry,
} from "./providerCatalog.js";
import type {
  AgentProviderDriver,
  AgentProviderInstanceDefinition,
  ValidatedMaterializedAgentProviderInstance,
} from "./providerDriver.js";
import type { AgentProviderReadiness } from "./readiness.js";
import { AgentProviderRegistryError } from "./registryErrors.js";
import { instanceCleanupError, materializeInstances, startInstanceDisposals, type InstanceLifecycleStatus } from "./registryInstances.js";

export {
  AGENT_PROVIDER_REGISTRY_ERROR_CODES,
  AgentProviderRegistryCleanupError,
  AgentProviderRegistryError,
  type AgentProviderRegistryErrorCode,
} from "./registryErrors.js";

// ------------------------------------------------------------------------------------------------
//                Registry Contract
// ------------------------------------------------------------------------------------------------

export interface AgentProviderRegistry {
  readonly listProviderCatalogEntries: () => readonly AgentProviderCatalogEntry[];
  readonly listInstanceCatalogEntries: () => readonly AgentProviderInstanceCatalogEntry[];
  readonly listInstances: () => readonly ValidatedMaterializedAgentProviderInstance[];
  readonly getInstance: (
    instanceId: AgentInstanceId,
  ) => ValidatedMaterializedAgentProviderInstance | null;
  readonly hasInstance: (instanceId: AgentInstanceId) => boolean;
  readonly requireInstance: (
    instanceId: AgentInstanceId,
  ) => ValidatedMaterializedAgentProviderInstance;
  readonly checkReadiness: (
    instanceId: AgentInstanceId,
    input?: Readonly<{ signal?: AbortSignal }>,
  ) => Promise<AgentProviderReadiness>;
  /** Disposes all instances within their cleanup deadlines. Resolves with any cleanup still owed. */
  readonly dispose: () => Promise<AgentCleanupOutcome>;
}

export interface CreateAgentProviderRegistryInput {
  readonly drivers: readonly AgentProviderDriver[];
  readonly definitions: readonly AgentProviderInstanceDefinition[];
}

// ------------------------------------------------------------------------------------------------
//                Driver and Definition Validation
// ------------------------------------------------------------------------------------------------

function validateDrivers(
  drivers: readonly AgentProviderDriver[],
): ReadonlyMap<AgentProviderKey, AgentProviderDriver> {
  const driverMap = new Map<AgentProviderKey, AgentProviderDriver>();
  for (const candidate of drivers) {
    let providerKey: AgentProviderKey;
    try {
      providerKey = parseAgentProviderKey(candidate?.providerKey);
    } catch (cause) {
      throw new AgentProviderRegistryError({
        code: "invalid_driver",
        message: "Agent provider driver has an invalid provider key.",
        cause,
      });
    }
    const supportsMultipleInstances = candidate.supportsMultipleInstances;
    const materialize = candidate.materialize;
    if (
      typeof supportsMultipleInstances !== "boolean" ||
      typeof materialize !== "function"
    ) {
      throw new AgentProviderRegistryError({
        code: "invalid_driver",
        providerKey,
        message: `Agent provider driver ${providerKey} has an invalid runtime contract.`,
      });
    }
    if (driverMap.has(providerKey)) {
      throw new AgentProviderRegistryError({
        code: "duplicate_provider",
        providerKey,
        message: `Duplicate agent provider driver registered for ${providerKey}.`,
      });
    }
    driverMap.set(
      providerKey,
      Object.freeze({
        providerKey,
        supportsMultipleInstances,
        materialize: (definition: AgentProviderInstanceDefinition) =>
          materialize.call(candidate, definition),
      }),
    );
  }
  return driverMap;
}

function validateDefinitions(input: {
  readonly definitions: readonly AgentProviderInstanceDefinition[];
  readonly drivers: ReadonlyMap<AgentProviderKey, AgentProviderDriver>;
}): void {
  const instanceIds = new Set<string>();
  const providerCounts = new Map<AgentProviderKey, number>();
  for (const definition of input.definitions) {
    const instanceId = parseAgentInstanceId(definition.instanceId);
    const providerKey = parseAgentProviderKey(definition.providerKey);
    if (instanceIds.has(instanceId)) {
      throw new AgentProviderRegistryError({
        code: "duplicate_instance",
        providerKey,
        instanceId,
        message: `Duplicate agent provider instance ${instanceId}.`,
      });
    }
    instanceIds.add(instanceId);

    const driver = input.drivers.get(providerKey);
    if (!driver) {
      throw new AgentProviderRegistryError({
        code: "provider_not_registered",
        providerKey,
        instanceId,
        message: `No agent provider driver is registered for ${providerKey}.`,
      });
    }
    const providerCount = (providerCounts.get(driver.providerKey) ?? 0) + 1;
    providerCounts.set(driver.providerKey, providerCount);
    if (!driver.supportsMultipleInstances && providerCount > 1) {
      throw new AgentProviderRegistryError({
        code: "multiple_instances_unsupported",
        providerKey: driver.providerKey,
        instanceId,
        message: `Agent provider ${driver.providerKey} does not support multiple instances.`,
      });
    }
  }
}

// ------------------------------------------------------------------------------------------------
//                Registry Construction
// ------------------------------------------------------------------------------------------------

export async function createAgentProviderRegistry(
  input: CreateAgentProviderRegistryInput,
): Promise<AgentProviderRegistry> {
  const drivers = validateDrivers(input.drivers);
  validateDefinitions({ definitions: input.definitions, drivers });
  const managedInstances = await materializeInstances({
    definitions: input.definitions,
    drivers,
  });
  const instanceMap = new Map(
    managedInstances.map((managed) => [managed.instance.instanceId, managed]),
  );
  const providerCatalog = createAgentProviderCatalogEntries(drivers.values());
  let registryStatus: InstanceLifecycleStatus = "active";
  const registryDisposal: AgentCleanupAttemptSlot = { current: null };

  const getInstance = (
    instanceIdInput: AgentInstanceId,
  ): ValidatedMaterializedAgentProviderInstance | null => {
    if (registryStatus !== "active") return null;
    const instanceId = parseAgentInstanceId(instanceIdInput);
    const managed = instanceMap.get(instanceId);
    return managed?.lifecycle.status === "active" ? managed.instance : null;
  };

  const lookupError = (
    instanceId: AgentInstanceId,
  ): AgentProviderRegistryError => {
    if (registryStatus !== "active") {
      return new AgentProviderRegistryError({
        code: "registry_disposed",
        instanceId,
        message: "Agent provider registry is disposed.",
      });
    }
    const managed = instanceMap.get(instanceId);
    return new AgentProviderRegistryError({
      code: managed ? "instance_disposed" : "instance_not_found",
      instanceId,
      providerKey: managed?.instance.capabilities.providerKey,
      message: managed
        ? `Agent provider instance ${instanceId} is disposed.`
        : `Agent provider instance ${instanceId} is not registered.`,
    });
  };

  const requireInstance = (
    instanceId: AgentInstanceId,
  ): ValidatedMaterializedAgentProviderInstance => {
    const instance = getInstance(instanceId);
    if (!instance) throw lookupError(instanceId);
    return instance;
  };

  /** The disposal of the attempt under way: at the registry's deadline, what its instances returned by then. */
  let disposals: ReturnType<typeof startInstanceDisposals> | undefined;

  const dispose = (): Promise<AgentCleanupOutcome> => {
    if (registryStatus === "disposed") return Promise.resolve(undefined);
    // Published before any instance's abort listener runs, so a disposal reentered from one joins this attempt. Its own
    // deadline is armed first, so an instance's listeners, or one instance's later start, never move its return.
    return enterCleanupAttempt(registryDisposal, {
      expired: () => {
        const cleanup = disposals?.now();
        if (cleanup && cleanup.failures.length > 0) throw instanceCleanupError(cleanup, dispose);
        return cleanup?.outcome ?? agentCleanupOwed(["agent provider registry disposal"]);
      },
      run: () => (disposals = startInstanceDisposals(managedInstances.map(({ instance }) => instance))).done
        .then((cleanup) => {
          if (cleanup.failures.length > 0) throw instanceCleanupError(cleanup, dispose);
          // An instance still owing work keeps the registry disposing: the next disposal calls through to it again.
          registryStatus = cleanup.outcome ? "dispose_owed" : "disposed";
          return cleanup.outcome;
        })
        .catch((error: unknown) => {
          registryStatus = "dispose_failed";
          throw error;
        }),
      begin: () => { registryStatus = "disposing"; },
    });
  };

  return Object.freeze({
    listProviderCatalogEntries: () =>
      registryStatus === "active" ? providerCatalog : [],
    listInstanceCatalogEntries: () =>
      registryStatus === "active"
        ? createAgentProviderInstanceCatalogEntries(
            managedInstances
              .filter(({ lifecycle }) => lifecycle.status === "active")
              .map(({ instance }) => instance),
          )
        : [],
    listInstances: () =>
      registryStatus === "active"
        ? managedInstances
            .filter(({ lifecycle }) => lifecycle.status === "active")
            .map(({ instance }) => instance)
        : [],
    getInstance,
    hasInstance: (instanceId: AgentInstanceId) =>
      getInstance(instanceId) !== null,
    requireInstance,
    checkReadiness: async (
      instanceId: AgentInstanceId,
      readinessInput?: Readonly<{ signal?: AbortSignal }>,
    ) => {
      return requireInstance(instanceId).checkReadiness(readinessInput);
    },
    dispose,
  });
}
