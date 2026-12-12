// ------------------------------------------------------------------------------------------------
//                pausedProvider.ts - The runtime fake with every native operation held on a latch
// ------------------------------------------------------------------------------------------------

import { parseAgentInstanceId } from "@agen-ai/agent-protocol";
import { createAgentProviderSessionCleanupError, type AgentProviderDriver, type AgentProviderSession } from "@agen-ai/agent-runtime";
import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { CANARY, createPausedCore, type Latch, type LatchKind, type LatchOutcome } from "./pausedCore.js";
import { createLoginState, harnessWork, waitUnlocked } from "./pausedHarness.js";
import { pausedAuthentication } from "./pausedLogin.js";
import { createPairGates, whenAborted, type Pair } from "./pausedPairs.js";
import { createSessionState, pausedSession } from "./pausedSession.js";
import { createPausedStore } from "./pausedStore.js";

export { CANARY, type Latch, type LatchKind, type LatchOutcome };
export const PAUSED_INSTANCE = "paused:api-key";
const SECOND_INSTANCE = "paused:second";
const READINESS_INSTANCE = "paused:readiness";

/** Catalog, account, resolution, instance disposal and readiness latches are held only when a scenario asks for them. */
export const ALL_LATCHES: readonly LatchKind[] = ["open", "open_cleanup", "resume", "close", "turn", "resolve", "interrupt", "steer",
  "catalog", "account", "login", "login_cleanup", "respond", "cancel", "sign_out", "record_save", "record_ack", "record_load", "record_delete",
  "dispose", "readiness"];
const DEFAULT_LATCHES = ALL_LATCHES.filter((kind) => !["catalog", "account", "resolve", "record_ack", "record_load", "dispose", "readiness"].includes(kind));

/** Called as a native resume starts and as a record is deleted, so a census judges each against the moment it happened. */
export interface PausedObserver {
  readonly resumed?: (sessionId: string, instance: number, owner: unknown) => void;
  readonly loginStarted?: (instance: number, liveSessions: readonly string[]) => void;
  readonly deleted?: (sessionId: string, owner: unknown, liveOn: (instance: number) => number) => void;
}

/**
 * One fake shared by every host that materializes it; each materialization is its own instance. `closeBound` makes every
 * third resolution ignore its abort and settle only once its session's native close starts; `pair` holds one native
 * operation until the host dispatches another on the same resource.
 */
export function createPausedProvider(options: Readonly<{ owner?: () => unknown; latches?: readonly LatchKind[]; observer?: PausedObserver;
  closeBound?: boolean; pair?: Pair | null }> = {}) {
  const owner = options.owner ?? (() => undefined);
  const core = createPausedCore(owner, options.latches ?? DEFAULT_LATCHES);
  const { hold, live, thrown } = core;
  const fake = createFakeAgentProvider({ authentication: { flows: ["device_code", "terminal"], requireCredentials: true } });
  const harness = createLoginState();
  const work = harnessWork(core, harness);
  const pairs = createPairGates(options.pair ?? null);
  const sessions = createSessionState();
  const { loginsLive } = harness;
  /** Openings that failed with their native session still live, and when: disposal must answer each at once. */
  const ownedOpenings: { readonly instance: number; readonly at: number }[] = [];
  const opensDuringLogin: unknown[] = [];
  /** Every native opening and resume, and when it reached the provider. */
  const opens: { readonly instance: number; readonly at: number }[] = [];
  /** Each materialized instance, the call whose async context made it, and whether its own dispose has succeeded. */
  const materializations: { readonly index: number; readonly owner: unknown; disposed: boolean }[] = [];
  const materialize = () => {
    const index = materializations.length;
    materializations.push({ index, owner: owner(), disposed: false });
    return index;
  };
  /** An instance's dispose may fail, leaving it live until a later dispose succeeds; its dispatch releases a held read. */
  const disposing = (index: number, dispose: () => unknown) => async () => {
    pairs.dispatched("dispose", `instance:${index}`);
    core.release(index);
    if (await hold("dispose", "instance", index) === "fail") throw thrown("dispose", "instance");
    await dispose();
    materializations[index]!.disposed = true;
  };
  const noteOpen = (instance: number) => {
    opens.push({ instance, at: core.now() });
    if ([...loginsLive.values(), ...harness.inputsLive.values()].includes(instance) || harness.signOutsLive.has(instance)) {
      opensDuringLogin.push(owner());
    }
  };
  const session = (instance: number, sessionId: string, inner: AgentProviderSession) =>
    pausedSession({ core, state: sessions, work, pairs, owner, closeBound: options.closeBound === true }, instance, sessionId, inner);
  /** The native session exists; the opening fails and owns its cleanup until a retry closes it. */
  const ownedFailure = (instance: number, openingInput: Parameters<typeof createAgentProviderSessionCleanupError>[0]["openingInput"],
    kind: "open" | "resume", opened: AgentProviderSession) => {
    const key = `${instance}:${openingInput.sessionId}`;
    harness.openingsLive.add(key);
    work.begin("opening", instance, openingInput.sessionId);
    ownedOpenings.push({ instance, at: core.now() });
    return createAgentProviderSessionCleanupError({
      providerKey: fake.definition.providerKey, openingInput, errors: [thrown(kind, openingInput.sessionId)],
      async retryCleanup() {
        const attempted = work.attempt("opening", instance, openingInput.sessionId, owner());
        if (await hold("open_cleanup", openingInput.sessionId, instance).finally(attempted) !== "succeed") throw thrown("open_cleanup", openingInput.sessionId);
        await opened.close({ reason: "error" });
        live(instance, openingInput.sessionId, -1);
        harness.openingsLive.delete(key);
        work.end("opening", instance, openingInput.sessionId);
      },
    });
  };

  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const index = materialize();
    const { resumption, authentication } = instance.adapter;
    const { configuration, authenticationState } = instance;
    if (resumption.kind !== "supported" || authentication.kind !== "supported" || configuration === undefined || authenticationState === undefined) {
      throw new Error("The paused fake resumes, signs in and publishes its catalog.");
    }
    const login = pausedAuthentication(core, harness, index, owner, authentication, pairs);
    const reads = `instance:${index}`;
    return { ...instance,
      configuration: { ...configuration, async listConfiguration(input) {
        await pairs.gate("read", reads, whenAborted(input?.signal));
        if (await hold("catalog", "instance", index, input?.signal) === "fail") throw thrown("catalog", "instance");
        return configuration.listConfiguration(input);
      } },
      authenticationState: { async read(input) {
        await waitUnlocked(harness, index, input?.signal);
        await pairs.gate("read", reads, whenAborted(input?.signal));
        if (await hold("account", "instance", index, input?.signal) === "fail") throw thrown("account", "instance");
        return authenticationState.read(input);
      } },
      dispose: disposing(index, () => instance.dispose()),
      adapter: { ...instance.adapter,
        async createSession(input) {
          noteOpen(index);
          const outcome = await hold("open", input.sessionId, index);
          if (outcome === "fail") throw thrown("open", input.sessionId);
          const opened = await instance.adapter.createSession(input);
          live(index, input.sessionId, 1);
          if (outcome === "fail_owned") throw ownedFailure(index, input, "open", opened);
          return session(index, input.sessionId, opened);
        },
        resumption: { kind: "supported", async resumeSession(input) {
          noteOpen(index);
          options.observer?.resumed?.(input.sessionId, index, owner());
          const outcome = await hold("resume", input.sessionId, index);
          if (outcome === "fail") throw thrown("resume", input.sessionId);
          const resumed = await resumption.resumeSession(input);
          live(index, input.sessionId, 1);
          if (outcome === "fail_owned") throw ownedFailure(index, input, "resume", resumed);
          return session(index, input.sessionId, resumed);
        } },
        authentication: { ...login, start(input) {
          const live = [...core.nativeLive].flatMap(([key, count]) => count > 0 && key.startsWith(`${index}:`) ? [key.slice(`${index}:`.length)] : []);
          options.observer?.loginStarted?.(index, live);
          return login.start(input);
        } },
      },
    };
  } };
  /**
   * An instance without an authentication-state port: its sign-in comes from readiness, whose native read lets the
   * calling read abort as it enters (`enter` on the caller) and then holds in cleanup, ignoring that abort.
   */
  const readinessDriver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const { authenticationState: _omitted, ...instance } = await fake.driver.materialize(definition);
    const index = materialize();
    return { ...instance,
      async checkReadiness(input) {
        (owner() as { enter?: () => void } | undefined)?.enter?.();
        await pairs.gate("read", `instance:${index}`, whenAborted(input?.signal));
        await hold("readiness", "instance", index);
        return instance.checkReadiness(input);
      },
      dispose: disposing(index, () => instance.dispose()),
    };
  } };

  const paused = createPausedStore(core, owner, options.observer?.deleted);
  const definition = { ...fake.definition, instanceId: parseAgentInstanceId(PAUSED_INSTANCE), driverConfiguration: { apiKey: "sk-paused-key" } };
  /** The application's own driver for this provider fails to materialize with harness text in its error and cause. */
  const failingDriver: AgentProviderDriver = { ...fake.driver, async materialize() { throw thrown("materialize", PAUSED_INSTANCE); } };
  /** A two-instance startup whose second instance fails to materialize, so the first is rolled back through its own dispose. */
  const startupDriver: AgentProviderDriver = { ...driver, async materialize(candidate) {
    if (candidate.instanceId === SECOND_INSTANCE) throw thrown("materialize", SECOND_INSTANCE);
    return driver.materialize(candidate);
  } };
  return { ...core, ...harness, ...paused, ...sessions, fake, driver, failingDriver, startupDriver, readinessDriver, definition,
    startupDefinitions: [definition, { ...definition, instanceId: parseAgentInstanceId(SECOND_INSTANCE) }],
    readinessDefinition: { ...definition, instanceId: parseAgentInstanceId(READINESS_INSTANCE) },
    opensDuringLogin, opens, ownedOpenings, pairs, materializations, instanceReleased: (instance = 0) => core.released(instance) };
}

export type PausedProvider = ReturnType<typeof createPausedProvider>;

/** Releases the one pending latch of `kind` once the host has reached it. */
export async function release(provider: PausedProvider, kind: LatchKind, outcome: LatchOutcome = "succeed"): Promise<void> {
  for (let round = 0; round < 50; round += 1) {
    const latch = provider.pending.find((candidate) => candidate.kind === kind);
    if (latch !== undefined) return latch.release(outcome);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`No native ${kind} operation is waiting; pending: ${provider.pending.map((latch) => latch.kind).join(", ") || "none"}.`);
}

export const isPending = (provider: PausedProvider, kind: LatchKind) => provider.pending.some((latch) => latch.kind === kind);

export const totalLive = (provider: PausedProvider) => [...provider.nativeLive.values()].reduce((sum, count) => sum + count, 0);

/** Disposes the host, releasing every native step it waits on, so a scenario ends with nothing native or timed left. */
export async function disposeReleasing(provider: PausedProvider, host: Readonly<{ dispose: () => Promise<void> }>): Promise<void> {
  let settled = false;
  const disposal = host.dispose().finally(() => { settled = true; });
  for (let round = 0; !settled && round < 500; round += 1) {
    provider.pending[0]?.release("succeed");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await disposal;
}
