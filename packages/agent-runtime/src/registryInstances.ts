// ------------------------------------------------------------------------------------------------
//                registryInstances.ts - Materialized instances and their disposal, every outcome reported - Dependencies: cleanupAttempts, providerValues, registryErrors
// ------------------------------------------------------------------------------------------------

import {
  parseAgentCapabilities,
  parseAgentInstanceId,
  type AgentInstanceId,
  type AgentProviderKey,
} from "@agen-ai/agent-protocol";

import { validateAgentAccountQuotaPort } from "./accountQuota/validation.js";
import { validateAgentProviderAdapter } from "./adapterValidation.js";
import { agentCleanupOwed, combineAgentCleanupOutcomes, type AgentCleanupOutcome } from "./cleanupOutcome.js";
import { validateAgentEnvironmentDiscoveryPort } from "./environment/validation.js";
import { validateAgentInstanceAuthenticationStatePort, validateAgentInstanceConfigurationPort } from "./instancePorts.js";
import type { MaybePromise } from "./foundation.js";
import { createAgentCleanupAttempts } from "./cleanupAttempts.js";
import {
  AgentProviderConfigurationError,
  type AgentProviderDriver,
  type AgentProviderInstanceDefinition,
  type AgentProviderReadinessCheckInput,
  type MaterializedAgentProviderInstance,
  type ValidatedMaterializedAgentProviderInstance,
} from "./providerDriver.js";
import { inspectProviderValue } from "./providerValues.js";
import { validateAgentProviderReadiness } from "./readiness.js";
import {
  AgentProviderRegistryCleanupError,
  AgentProviderRegistryError,
  type AgentProviderRegistryErrorInput,
} from "./registryErrors.js";

// ------------------------------------------------------------------------------------------------
//                Instance Lifecycle
// ------------------------------------------------------------------------------------------------

export type InstanceLifecycleStatus = "active" | "disposing" | "dispose_failed" | "dispose_owed" | "disposed";

export interface ManagedInstance {
  readonly instance: ValidatedMaterializedAgentProviderInstance;
  readonly lifecycle: { status: InstanceLifecycleStatus };
}

const disposedError = () => new DOMException("The provider instance was disposed.", "AbortError");

export function managedInstance(rawInstance: MaterializedAgentProviderInstance, providerKey: AgentProviderKey): ManagedInstance {
  if (
    !rawInstance
    || typeof rawInstance !== "object"
    || typeof rawInstance.checkReadiness !== "function"
    || typeof rawInstance.dispose !== "function"
    || (rawInstance.reportApplicationCallbackFailure !== undefined && typeof rawInstance.reportApplicationCallbackFailure !== "function")
  ) {
    throw new AgentProviderRegistryError({
      code: "instance_contract_mismatch",
      providerKey,
      message: "Materialized instance must expose callable readiness and disposal ports.",
    });
  }
  const capabilities = parseAgentCapabilities(rawInstance.capabilities);
  const checkReadiness = rawInstance.checkReadiness.bind(rawInstance);
  const dispose = rawInstance.dispose.bind(rawInstance);
  const lifecycle: ManagedInstance["lifecycle"] = { status: "active" };
  const quotaLifetime = new AbortController();
  const environmentLifetime = new AbortController();
  const instancePortLifetime = new AbortController();
  const configuration = validateAgentInstanceConfigurationPort({
    capabilities, port: rawInstance.configuration, signal: instancePortLifetime.signal,
  });
  const authenticationState = validateAgentInstanceAuthenticationStatePort({
    providerKey, port: rawInstance.authenticationState, signal: instancePortLifetime.signal,
  });
  const instance: ValidatedMaterializedAgentProviderInstance = Object.freeze({
    ...(configuration === undefined ? {} : { configuration }),
    ...(authenticationState === undefined ? {} : { authenticationState }),
    instanceId: parseAgentInstanceId(rawInstance.instanceId),
    capabilities,
    adapter: validateAgentProviderAdapter(capabilities, rawInstance.adapter, rawInstance.reportApplicationCallbackFailure),
    accountQuota: validateAgentAccountQuotaPort({ providerKey, port: rawInstance.accountQuota, signal: quotaLifetime.signal }),
    environment: validateAgentEnvironmentDiscoveryPort({
      providerKey, capability: capabilities.environment.instance, port: rawInstance.environment, signal: environmentLifetime.signal,
    }),
    checkReadiness: async (input?: AgentProviderReadinessCheckInput) => validateAgentProviderReadiness(await checkReadiness(input)),
    // Work the provider still owes keeps the instance disposing: the next disposal calls through to it again.
    dispose: createAgentCleanupAttempts({
      providerKey,
      run: () => dispose(),
      owed: () => ["instance disposal"],
      begin() {
        lifecycle.status = "disposing";
        quotaLifetime.abort(disposedError());
        environmentLifetime.abort(disposedError());
        instancePortLifetime.abort(disposedError());
      },
      settled(outcome) { lifecycle.status = outcome === "failed" ? "dispose_failed" : outcome ? "dispose_owed" : "disposed"; },
    }),
  });
  if (capabilities.providerKey !== providerKey) {
    throw new AgentProviderRegistryError({
      code: "instance_contract_mismatch",
      providerKey,
      instanceId: instance.instanceId,
      message: "Materialized instance capabilities identify another provider.",
    });
  }
  return { instance, lifecycle };
}

// ------------------------------------------------------------------------------------------------
//                Disposal
// ------------------------------------------------------------------------------------------------

interface DisposableInstance {
  readonly instanceId: AgentInstanceId;
  readonly dispose: () => MaybePromise<AgentCleanupOutcome | void>;
}

export interface InstancesCleanup {
  readonly failures: readonly AgentInstanceId[];
  readonly errors: readonly unknown[];
  readonly owedInstanceIds: readonly AgentInstanceId[];
  /** Each instance's owed entries, prefixed by its ID; each instance is bounded by its own outcome's limit. */
  readonly outcome: AgentCleanupOutcome;
}

/** Every instance's disposal started at once and each one settled: a failure hides no other instance's outcome. */
export function disposeEveryInstance(instances: readonly DisposableInstance[]): Promise<InstancesCleanup> {
  return startInstanceDisposals(instances).done;
}

/**
 * Every instance's disposal started at once. `done` settles once each one has; `now` is what they returned so far, each
 * one still disposing owing its `instance disposal`, which is what its own deadline returns.
 */
export function startInstanceDisposals(instances: readonly DisposableInstance[]): Readonly<{
  done: Promise<InstancesCleanup>;
  now: () => InstancesCleanup;
}> {
  const results: (PromiseSettledResult<AgentCleanupOutcome | void> | undefined)[] = instances.map(() => undefined);
  const done = Promise.all(instances.map((instance, index) => Promise.resolve().then(() => instance.dispose()).then(
    (value) => { results[index] = { status: "fulfilled", value }; },
    (reason: unknown) => { results[index] = { status: "rejected", reason }; },
  ))).then(() => summarize(instances, results as PromiseSettledResult<AgentCleanupOutcome | void>[]));
  return { done, now: () => summarize(instances, results.map((result) => result ?? { status: "fulfilled", value: agentCleanupOwed(["instance disposal"]) })) };
}

function summarize(instances: readonly DisposableInstance[], results: readonly PromiseSettledResult<AgentCleanupOutcome | void>[]): InstancesCleanup {
  const failures: AgentInstanceId[] = [];
  const errors: unknown[] = [];
  const owedInstanceIds: AgentInstanceId[] = [];
  const outcomes = results.map((result, index) => {
    const { instanceId } = instances[index]!;
    if (result.status === "rejected") {
      failures.push(instanceId);
      errors.push(result.reason);
      return undefined;
    }
    if (!result.value) return undefined;
    owedInstanceIds.push(instanceId);
    return agentCleanupOwed(result.value.owed.map((entry) => `${instanceId}: ${entry}`));
  });
  return { failures, errors, owedInstanceIds, outcome: combineAgentCleanupOutcomes(outcomes) };
}

const failureCause = (errors: readonly unknown[]) =>
  errors.length === 0 ? undefined : errors.length === 1 ? errors[0] : new AggregateError(errors, "Agent provider cleanup operations failed.");

/** A disposal with failures: what still owes work reported beside them, and `retry` to drive both again. */
export function instanceCleanupError(cleanup: InstancesCleanup, retry: () => Promise<AgentCleanupOutcome>): AgentProviderRegistryCleanupError {
  return new AgentProviderRegistryCleanupError({
    code: "instance_cleanup_failed",
    instanceId: cleanup.failures[0],
    cleanupFailureInstanceIds: cleanup.failures,
    ...(cleanup.outcome === undefined ? {} : { cleanupOutcome: cleanup.outcome }),
    retryCleanup: retry,
    message: `${cleanup.failures.length} agent provider cleanup operation(s) failed.`,
    cause: failureCause(cleanup.errors),
  });
}

/** Drives every instance's disposal again: what still owes work, or a cleanup error with its own retry. */
function retryInstances(instances: readonly DisposableInstance[]): () => Promise<AgentCleanupOutcome> {
  const retry = async (): Promise<AgentCleanupOutcome> => {
    const cleanup = await disposeEveryInstance(instances);
    if (cleanup.failures.length > 0) throw instanceCleanupError(cleanup, retry);
    return cleanup.outcome;
  };
  return retry;
}

/**
 * A failed materialization: the instances it made disposed, those failing or owing counted. Unfinished work makes it a
 * cleanup error with a retry for them; otherwise it is a plain registry error.
 */
async function materializationError(
  instances: readonly DisposableInstance[],
  error: Omit<AgentProviderRegistryErrorInput, "cleanupFailureInstanceIds" | "cleanupOutcome" | "retryCleanup">,
): Promise<AgentProviderRegistryError> {
  const cleanup = await disposeEveryInstance(instances);
  const unfinished = [...cleanup.failures, ...cleanup.owedInstanceIds];
  const input: AgentProviderRegistryErrorInput = {
    ...error,
    cleanupFailureInstanceIds: unfinished,
    ...(cleanup.outcome === undefined ? {} : { cleanupOutcome: cleanup.outcome }),
  };
  return unfinished.length === 0
    ? new AgentProviderRegistryError(input)
    : new AgentProviderRegistryCleanupError({ ...input, retryCleanup: retryInstances(instances) });
}

// ------------------------------------------------------------------------------------------------
//                Materialization
// ------------------------------------------------------------------------------------------------

export async function materializeInstances(input: {
  readonly definitions: readonly AgentProviderInstanceDefinition[];
  readonly drivers: ReadonlyMap<AgentProviderKey, AgentProviderDriver>;
}): Promise<readonly ManagedInstance[]> {
  const instances: ManagedInstance[] = [];
  const made = () => instances.map(({ instance }) => instance);
  for (const definition of input.definitions) {
    const driver = input.drivers.get(definition.providerKey)!;
    let rawInstance: MaterializedAgentProviderInstance;
    try {
      rawInstance = await driver.materialize(definition);
    } catch (error) {
      const configuration = inspectProviderValue(() => error instanceof AgentProviderConfigurationError, false);
      throw await materializationError(made(), {
        code: configuration ? "invalid_instance_configuration" : "instance_materialization_failed",
        providerKey: definition.providerKey,
        instanceId: definition.instanceId,
        message: configuration
          ? `Agent provider configuration is invalid for ${definition.instanceId}.`
          : `Agent provider instance ${definition.instanceId} could not be materialized.`,
        cause: error,
      });
    }

    let managed: ManagedInstance;
    try {
      managed = managedInstance(rawInstance, definition.providerKey);
      if (managed.instance.instanceId !== definition.instanceId) {
        throw new AgentProviderRegistryError({
          code: "instance_contract_mismatch",
          providerKey: definition.providerKey,
          instanceId: definition.instanceId,
          message: "Materialized instance returned another instanceId.",
        });
      }
    } catch (error) {
      // The rejected instance is disposed through its raw port, one attempt at a time, beside the instances made before it.
      const rejected: DisposableInstance = {
        instanceId: definition.instanceId,
        dispose: createAgentCleanupAttempts({
          providerKey: definition.providerKey,
          run: () => rawInstance.dispose(),
          owed: () => ["instance disposal"],
        }),
      };
      throw await materializationError([rejected, ...made()], {
        code: "instance_contract_mismatch",
        providerKey: definition.providerKey,
        instanceId: definition.instanceId,
        message: inspectProviderValue(() => error instanceof AgentProviderRegistryError && typeof error.message === "string" ? error.message : undefined, undefined)
          ?? `Materialized instance ${definition.instanceId} violates the provider contract.`,
        cause: error,
      });
    }
    instances.push(managed);
  }
  return instances;
}
