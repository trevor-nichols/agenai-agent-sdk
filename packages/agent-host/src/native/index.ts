// ------------------------------------------------------------------------------------------------
//                index.ts - The native module: the only code that calls provider objects - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type { AgentConfigurationCatalog } from "@agen-ai/agent-protocol";
import {
  AgentProviderRegistryCleanupError,
  createAgentProviderRegistry,
  requireAgentCleanupComplete,
  type AgentAuthenticationState,
  type ValidatedMaterializedAgentProviderInstance,
} from "@agen-ai/agent-runtime";

import { cleanupError, type AgentHostError } from "../errors.js";
import { fromProvider, providerFailure } from "../failures.js";
import { isInstance } from "../inspection.js";
import { createInstanceLedger } from "../ledger.js";
import type { CreateAgentHostInput } from "../types.js";
import { callNative } from "./calls.js";
import { forCaller, untilAborted } from "./contracts.js";
import { nativeLogin } from "./login.js";
import { nativeSessions } from "./sessions.js";

export type { NativeSession, NativeTurn, ResolutionRefusal, TurnEnding } from "./contracts.js";

// ------------------------------------------------------------------------------------------------
//                Native Instance
// ------------------------------------------------------------------------------------------------

/**
 * Native effects return host outcomes. Steering can also report dispatch while consumption is pending.
 * Reads return data. Provider errors cross this boundary as fresh host errors.
 */
function nativeInstance(instance: ValidatedMaterializedAgentProviderInstance, disposedError: () => AgentHostError) {
  const ledger = createInstanceLedger(disposedError);
  /**
   * A port read's entry ends when the provider's own read settles, which can be after the read rejected on an abort.
   * An opening's `preflight` settles only then too: the opening it belongs to never outlives a read it started.
   */
  const observed = <Value>(kind: "preflight" | "read", caller: AbortSignal | undefined,
    read: (input: Readonly<{ signal: AbortSignal; onProviderSettled: () => void }>) => Value | PromiseLike<Value>): Promise<Value> => {
    const entry = ledger.start(kind, "work", caller);
    const settled = Promise.withResolvers<void>();
    const onProviderSettled = () => {
      entry.done();
      settled.resolve();
    };
    let result: Promise<Value>;
    try { result = Promise.resolve(read({ signal: entry.signal, onProviderSettled })); } catch (error) { onProviderSettled(); result = Promise.reject(error); }
    entry.started();
    return kind === "read" ? result : result.finally(() => settled.promise);
  };

  return Object.freeze({
    instanceId: instance.instanceId,
    capabilities: instance.capabilities,
    ledger,
    publishesCatalog: instance.configuration !== undefined,
    resumes: instance.adapter.resumption.kind === "supported",
    branches: instance.adapter.branching.kind === "through_turn",

    readCatalog(kind: "preflight" | "read", caller?: AbortSignal): Promise<AgentConfigurationCatalog> {
      const port = instance.configuration!;
      return forCaller(caller, "The provider could not read its configuration.",
        untilAborted(observed(kind, caller, (input) => port.listConfiguration(input)), caller));
    },
    /** The instance's sign-in state; without an authentication-state port, its readiness decides. */
    readSignIn(caller?: AbortSignal): Promise<AgentAuthenticationState> {
      const message = "The harness sign-in state could not be read.";
      const port = instance.authenticationState;
      if (port !== undefined) return forCaller(caller, message, untilAborted(observed("read", caller, (input) => port.read(input)), caller));
      const readiness = callNative(ledger, "read", "work", (signal) => instance.checkReadiness({ signal }), caller);
      return forCaller(caller, message, untilAborted(readiness, caller)).then((checked) => Object.freeze({
        status: checked.status === "ready" ? "authenticated" : checked.status === "missing_credentials" ? "unauthenticated" : "unknown",
        checkedAt: checked.checkedAt,
      }));
    },
    ...nativeSessions(ledger, instance),
    ...nativeLogin(ledger, instance.adapter.authentication, instance.instanceId),
  });
}

export type NativeInstance = ReturnType<typeof nativeInstance>;

const REGISTRY_FAILED = "The provider registry could not be created.";

/**
 * A construction whose rollback left instance cleanup unfinished rejects with a cleanup owner, so the application can
 * release every instance the failed construction materialized. Its retry drives the registry's current retry: a retry
 * that fails again hands over the registry's newer cleanup error, and work still owed leaves the cleanup incomplete.
 */
export async function createNativeRegistry(input: Pick<CreateAgentHostInput, "drivers" | "instances">, disposedError: () => AgentHostError) {
  let registry: Awaited<ReturnType<typeof createAgentProviderRegistry>>;
  try {
    registry = await createAgentProviderRegistry({ drivers: input.drivers, definitions: input.instances });
  } catch (error) {
    const rollback = isInstance(error, AgentProviderRegistryCleanupError) ? error : null;
    if (rollback === null) throw providerFailure(error, REGISTRY_FAILED);
    let current = rollback;
    throw cleanupError([providerFailure(error, REGISTRY_FAILED)],
      () => fromProvider("The provider could not dispose an instance it materialized.", async () => {
        try {
          requireAgentCleanupComplete(await current.retryCleanup());
        } catch (failure) {
          if (isInstance(failure, AgentProviderRegistryCleanupError)) current = failure;
          throw failure;
        }
      }));
  }
  const instances = new Map<string, NativeInstance>(registry.listInstances()
    .map((instance) => [instance.instanceId, nativeInstance(instance, disposedError)]));
  return Object.freeze({
    instance: (instanceId: string) => instances.get(instanceId) ?? null,
    all: () => [...instances.values()],
    /** A disposal the runtime returns with work still owed has not proved the instances disposed, so it fails and is retried. */
    dispose: () => fromProvider("The provider could not dispose its instances.", async () => {
      requireAgentCleanupComplete(await registry.dispose());
    }),
  });
}
