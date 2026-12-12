import type { CodexCallWaiters } from '../client/joinedCall.js';
// ------------------------------------------------------------------------------------------------
//                clients.ts - The Codex processes an adapter owns, with each session's environment lease
// ------------------------------------------------------------------------------------------------

import type { AgentInstanceId, AgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderSessionContext } from '@agen-ai/agent-runtime';

import type { ProviderEnvironmentSource, ProviderEnvironmentSourceLease } from '@agen-ai/provider-kit/node';
import type { CodexProviderAdapterOptions, CodexTransportFactoryInput } from '../adapter/contracts.js';
import { CodexAppServerClient } from '../client.js';
import { createCodexEnvironmentObservation, type CodexEnvironmentObservation } from '../environment/observation.js';
import { CODEX_NATIVE_SKILL_AUTHORITY, type CodexPreparedSkillLoading } from '../environment/skillRoots.js';

/** `disposing` from a disposal's start for as long as any work is owed, a failed stop included; `disposed` once none is. */
type CodexProviderDisposalStatus =
  | "active"
  | "disposing"
  | "disposed";

interface CodexTrackedClient {
  readonly client: CodexAppServerClient;
}

interface CodexSessionResources {
  readonly loading: CodexPreparedSkillLoading;
  observation: CodexEnvironmentObservation | null;
  homeSource?: ProviderEnvironmentSource;
}

export function createCodexClientResources(options: Pick<CodexProviderAdapterOptions,
  'environment' | 'sessionEnvironmentSource' | 'homes' | 'transportFactory' | 'clientInfo' | 'captureAccountQuotaNotification'
> & Partial<Pick<CodexProviderAdapterOptions, 'display'>> & {
  readonly instanceId: AgentInstanceId;
  readonly now: () => Date;
  readonly disposalWaiters?: CodexCallWaiters;
}) {
  const now = options.now;
  const cleanupClients = new Set<CodexAppServerClient>();
  const clientConstructions = new Set<Promise<void>>();
  /**
   * Each session close under way, by its session, its settle and cleanup both: the session's processes, those it
   * opens to reach Codex again included, are its own until then, and disposal only joins it.
   */
  const closes = new Map<Promise<void>, string>();
  /** The session each session client serves, and the clients a login runs. */
  const sessionOf = new Map<CodexAppServerClient, string>();
  const loginClients = new Set<CodexAppServerClient>();
  const stopping = new Map<CodexAppServerClient, Promise<void>>();
  const sessionResources = new Map<CodexAppServerClient, CodexSessionResources>();
  /** A stop that failed after its process exited, until the session's close or opening cleanup takes it. */
  const owedFailures = new Map<CodexAppServerClient, unknown>();
  /** The clients the disposal under way has tried to stop: its seal leaves one that failed to the next disposal. */
  let disposalTried = new Set<CodexAppServerClient>();
  let disposalStatus: CodexProviderDisposalStatus = "active";
  let disposePromise: Promise<void> | null = null;

  const closing = (sessionId: string) => [...closes.values()].includes(sessionId);
  function assertNotDisposed(): void {
    if (disposalStatus !== "active") {
      throw new Error("Codex provider instance is disposed.");
    }
  }
  /** Active, every process starts; disposing, only one a registered close opens for its own session. */
  function assertAdmitted(input: CodexTransportFactoryInput): void {
    if (disposalStatus === 'disposing' && input.operation === 'session' && input.sessionId !== undefined && closing(input.sessionId)) return;
    assertNotDisposed();
  }

  /** One stop per client at a time, whoever asks: a close's cleanup and the disposal share it, and a failed one is retried. */
  function closeTrackedClient(client: CodexAppServerClient): Promise<void> {
    const pending = stopping.get(client);
    if (pending) return pending;
    const stop = (async () => {
      const resources = sessionResources.get(client);
      resources?.observation?.dispose();
      resources?.homeSource?.dispose();
      const loading = resources?.loading;
      await client.close();
      if (loading && loading.kind !== 'empty') await loading.dispose();
      sessionResources.delete(client);
      sessionOf.delete(client);
      loginClients.delete(client);
      cleanupClients.delete(client);
      owedFailures.delete(client);
    })();
    stopping.set(client, stop);
    void stop.finally(() => { if (stopping.get(client) === stop) stopping.delete(client); }).catch(() => undefined);
    return stop;
  }

  /**
   * A client's stop as far as its process's observed exit: what the stop does after (the session home's release) goes on,
   * owned by the stop, which disposal and the session's close still join. A stop that fails before the exit fails this.
   */
  function stopProcess(client: CodexAppServerClient): Promise<void> {
    const stop = closeTrackedClient(client);
    void stop.catch((error: unknown) => { owedFailures.set(client, error); });
    const closed = client.processClosed();
    return closed ? Promise.race([stop, closed]) : stop;
  }

  /**
   * Every process the session still owns, driven to its full stop: one under way is joined, one whose stop failed after
   * its exit fails this once with that failure, and, with `retry` (a close's cleanup, not an opening's), one whose stop
   * failed before is tried again.
   */
  async function joinSessionStops(sessionId: string, retry = true): Promise<void> {
    const failures: unknown[] = [];
    await Promise.all([...cleanupClients].filter((client) => sessionOf.get(client) === sessionId).map(async (client) => {
      const owed = owedFailures.has(client) && !stopping.has(client);
      try {
        if (owed) throw owedFailures.get(client);
        if (retry || stopping.has(client)) await closeTrackedClient(client);
      } catch (error) {
        failures.push(error);
      } finally {
        owedFailures.delete(client);
      }
    }));
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `${failures.length} Codex session process stops failed.`);
  }

  async function createTrackedClient(
    input: CodexTransportFactoryInput,
  ): Promise<CodexTrackedClient> {
    assertAdmitted(input);
    const construction = Promise.withResolvers<void>();
    clientConstructions.add(construction.promise);
    try {
      const capture = options.captureAccountQuotaNotification?.();
      const transport = await options.transportFactory(input);
      const ownHome = input.sessionId !== undefined && options.homes.sessionBinding(input.sessionId)?.instanceHome === false;
      const onAccountQuotaNotification = ownHome ? undefined : capture;
      const client = new CodexAppServerClient({
        transport,
        clientName: options.clientInfo.name,
        clientVersion: options.clientInfo.version,
        now,
        ...(options.display === undefined ? {} : { display: options.display }),
        ...(onAccountQuotaNotification === undefined ? {} : { onAccountQuotaNotification }),
      });
      cleanupClients.add(client);
      if (input.operation === 'session' && input.sessionId !== undefined) sessionOf.set(client, input.sessionId);
      if (input.operation === 'provider_auth') loginClients.add(client);
      assertAdmitted(input);
      return { client };
    } finally {
      clientConstructions.delete(construction.promise);
      construction.resolve();
    }
  }

  async function createLoginClient(attemptId: string, signal: AbortSignal): Promise<CodexAppServerClient> {
    const trackedClient = await createTrackedClient({
      operation: "provider_auth",
      attemptId,
      signal,
      instanceId: options.instanceId,
    });
    return trackedClient.client;
  }

  /** A session in a session home leases its environment from that home, as of the account Codex admitted it with. */
  function sessionHomeSource(sessionId: string): ProviderEnvironmentSource {
    const binding = options.homes.sessionBinding(sessionId);
    if (!binding) throw new Error('codex_session_home_unbound');
    const source = options.sessionEnvironmentSource(binding);
    if (binding.revision() === binding.admitted) return source;
    source.dispose();
    throw new Error('codex_environment_source_changed');
  }

  async function createSessionClient(context: AgentProviderSessionContext) {
    const instanceSource = options.homes.sessionHome === undefined ? options.environment.source.refresh() : null;
    const skillLoading = await options.environment.prepareSkillLoading(context);
    let tracked: CodexTrackedClient;
    try {
      if (instanceSource?.isCurrent() === false) throw new Error('codex_environment_source_changed');
      tracked = await createTrackedClient({
        operation: 'session', sessionId: context.sessionId, instanceId: options.instanceId,
        configuration: context.configuration, signal: context.signal,
        workingDirectory: context.workingDirectory,
      });
    } catch (error) {
      if (skillLoading.kind !== 'empty') await skillLoading.dispose();
      throw error;
    }
    const resources: CodexSessionResources = { loading: skillLoading, observation: null };
    sessionResources.set(tracked.client, resources);
    if (instanceSource) return { ...tracked, skillLoading, source: instanceSource };
    try {
      resources.homeSource = sessionHomeSource(context.sessionId);
      return { ...tracked, skillLoading, source: resources.homeSource.refresh() };
    } catch (error) {
      await closeTrackedClient(tracked.client).catch(() => undefined);
      throw error;
    }
  }

  function createSessionEnvironment(input: {
    readonly client: CodexAppServerClient;
    readonly context: AgentProviderSessionContext;
    readonly threadId: string;
    readonly skillLoading: CodexPreparedSkillLoading;
    readonly source: ProviderEnvironmentSourceLease;
  }) {
    const observation = createCodexEnvironmentObservation({
      client: input.client, workingDirectory: input.context.workingDirectory, threadId: input.threadId,
      source: input.source, now,
      loading: input.skillLoading.kind !== 'empty' ? input.skillLoading.authority : CODEX_NATIVE_SKILL_AUTHORITY,
      ...(options.display === undefined ? {} : { display: options.display }),
    });
    observation.assertCurrent(input.context.signal);
    const resources = sessionResources.get(input.client);
    if (!resources) throw new Error('codex_environment_session_unavailable');
    resources.observation = observation;
    return observation;
  }

  /**
   * Every stop and every join at once: each client no close or login holds is stopped now; each close, the login's
   * end and each construction is joined, a close registered meanwhile included, and a client one of them leaves
   * behind is stopped once it ends. Settles once none remains, whatever any took: no client is stopped only after the
   * joins. A stop that failed leaves its client owned, for the next disposal to stop again. `drained` runs in the turn
   * that finds nothing pending, before any other code can register a close.
   */
  async function disposeClients(
    login: Promise<unknown> | undefined,
    tried: Set<CodexAppServerClient>,
    drained?: () => void,
  ): Promise<void> {
    let loginHolds = login !== undefined;
    const loginEnded = login?.then(() => { loginHolds = false; }, () => { loginHolds = false; });
    const held = (client: CodexAppServerClient) => {
      const session = sessionOf.get(client);
      return (session !== undefined && closing(session)) || (loginHolds && loginClients.has(client));
    };
    const failures = new Map<CodexAppServerClient, unknown>();
    for (;;) {
      for (const client of cleanupClients) {
        if (options.disposalWaiters) client.joinDisposal(options.disposalWaiters);
        if (tried.has(client) || held(client)) continue;
        tried.add(client);
        void closeTrackedClient(client).catch((error: unknown) => { failures.set(client, error); });
      }
      const pending = [...closes.keys(), ...clientConstructions, ...stopping.values(), ...(loginHolds && loginEnded ? [loginEnded] : [])];
      if (pending.length === 0) {
        drained?.();
        break;
      }
      await Promise.race(pending.map((work) => work.then(() => undefined, () => undefined)));
    }
    // A failed stop that a later stop of the same client undid, a close's retry, is owed to no one.
    const owed = [...failures].flatMap(([client, error]) => cleanupClients.has(client) ? [error] : []);
    if (owed.length > 0) {
      throw new AggregateError(owed, `${owed.length} Codex provider client cleanup operation(s) failed.`);
    }
  }

  return Object.freeze({
    /** Whether an opening for `sessionId` may start: while active, or disposing for a session whose close is registered. */
    assertActive: (sessionId?: AgentSessionId) => sessionId === undefined ? assertNotDisposed()
      : assertAdmitted({ operation: 'session', sessionId, instanceId: options.instanceId }),
    isActive: () => disposalStatus === 'active',
    createSessionClient,
    createLoginClient,
    createSessionEnvironment,
    closeClient: closeTrackedClient,
    stopProcess,
    joinSessionStops,
    /** A session's close under way, until its settle and cleanup both end; disposal joins it, and admits its reopens. */
    joinClose(sessionId: string, finished: Promise<void>) {
      closes.set(finished, sessionId);
      void finished.finally(() => closes.delete(finished)).catch(() => undefined);
    },
    /**
     * `login`, the active login's own end: its process is the login's until then. Disposal stays open to registered closes
     * after this settles, failed or not, until `seal`: a failed stop is owed work, never the end of admission.
     */
    dispose: (login?: Promise<unknown>) => {
      if (disposalStatus === "disposed") return Promise.resolve();
      if (disposePromise) return disposePromise;

      disposalTried = new Set();
      const tried = disposalTried;
      disposalStatus = "disposing";
      const currentDisposePromise = disposeClients(login, tried).finally(() => {
        disposePromise = null;
      });
      disposePromise = currentDisposePromise;
      return currentDisposePromise;
    },
    /**
     * Ends admission once the instance's disposal no longer needs it: the turn that finds no close, construction or stop
     * pending and no client owed refuses the next, so every close admitted before is joined. A process whose stop failed
     * stays owned, so admission stays open to a registered close past the seal, and the next disposal stops it again.
     * Resolves to whether admission ended.
     */
    seal: async (): Promise<boolean> => {
      if (disposalStatus === "disposed") return true;
      disposalStatus = "disposing";
      let ended = false;
      await disposeClients(undefined, disposalTried, () => {
        if (cleanupClients.size > 0) return;
        disposalStatus = "disposed";
        ended = true;
      });
      return ended;
    },
  });
}

export type CodexClientResources = ReturnType<typeof createCodexClientResources>;
