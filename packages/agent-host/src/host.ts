// ------------------------------------------------------------------------------------------------
//                host.ts - Standalone host: instances, session ids and disposal - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import { parseAgentSessionId, type AgentSessionConfiguration, type AgentStructuredOutputRequest } from "@agen-ai/agent-protocol";

import { createAgentHostAuthenticationController, type AgentHostAuthenticationController } from "./authentication.js";
import { buildSessionConfiguration, readInstanceCatalog, sessionOutput } from "./configuration.js";
import { cleanupError, hostError, isHostCleanup } from "./errors.js";
import { createSessionIds } from "./ids.js";
import type { Fence } from "./ledger.js";
import { createAgentHostCapacity, validateAgentHostLimits } from "./limits.js";
import { createNativeRegistry, type NativeInstance } from "./native/index.js";
import {
  assertHostSessionResumable,
  discardAgentHostLiveSession,
  openAgentHostLiveSession,
  resumeAgentHostLiveSession,
  type AgentHostSessionContext,
  type LiveSession,
} from "./opening.js";
import { createRecordHold, returnOnFailure, type RecordHold } from "./records.js";
import { createAgentHostSession } from "./session.js";
import { createInMemoryAgentSessionStore } from "./store.js";
import { guardStore } from "./storeBoundary.js";
import type { AgentHost, AgentHostWithAuthenticationMethods, AgentHostAuthenticationState, AgentHostSession, AgentHostSessionRecord, CreateAgentHostInput } from "./types.js";

const DEFAULT_AUTHENTICATION_TIMEOUT_MS = 300_000;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 30_000;

interface NewSessionInput {
  readonly sessionId: string;
  readonly workingDirectory: string;
  readonly how: "create" | "branch";
  readonly output?: AgentStructuredOutputRequest;
  /** Reads the harness's catalog when the session needs one; the opening owns that read. */
  readonly configure: () => Promise<AgentSessionConfiguration>;
  readonly opening: (configuration: AgentSessionConfiguration, onBindingCreated: (binding: never) => void) => Readonly<{ sessionId: string }>;
}

/** `previous`: the stored record a resume took over, which a refused install hands back after the native close. */
type Opened = Readonly<{ context: AgentHostSessionContext; live: LiveSession; hold: RecordHold; created: boolean; previous?: AgentHostSessionRecord }>;

// ------------------------------------------------------------------------------------------------
//                Host Construction
// ------------------------------------------------------------------------------------------------

export async function createAgentHost(input: CreateAgentHostInput): Promise<AgentHostWithAuthenticationMethods> {
  const limits = validateAgentHostLimits(input.limits);
  const store = guardStore(input.store ?? createInMemoryAgentSessionStore());
  const disposedError = () => hostError("agent_host_disposed", "The agent host is disposed.");
  const native = await createNativeRegistry(input, disposedError);
  const capacity = createAgentHostCapacity(limits);
  const ids = createSessionIds();
  const logins = new Map<string, AgentHostAuthenticationController>();
  let disposed = false;
  let disposedCleanly = false;
  let disposal: Promise<void> | null = null;

  const assertActive = () => { if (disposed) throw disposedError(); };
  const requireInstance = (instanceId: string): NativeInstance => {
    assertActive();
    const instance = native.instance(instanceId);
    if (instance === null) throw hostError("agent_host_instance_unknown", `No instance ${JSON.stringify(instanceId)} is registered.`);
    return instance;
  };
  const login = (instance: NativeInstance) => {
    let controller = logins.get(instance.instanceId);
    if (controller === undefined) {
      controller = createAgentHostAuthenticationController({ native: instance,
        timeoutMs: limits.authenticationTimeoutMs ?? DEFAULT_AUTHENTICATION_TIMEOUT_MS, openings: () => [...openings.get(instance) ?? []] });
      logins.set(instance.instanceId, controller);
    }
    return controller;
  };

  const signInChanging = (instance: NativeInstance) => hostError("agent_host_authentication_in_progress",
    `Instance ${instance.instanceId} is changing its sign-in; open the session after it finishes.`);
  /**
   * Each instance's openings and stored resumes in flight, each as its session id's settlement: installed, rolled back
   * with the record's delete or restoring save, or handed to a cleanup owner.
   */
  const openings = new Map<NativeInstance, Set<Promise<void>>>();
  const admitted = (instance: NativeInstance, sessionId: string) => {
    const settled = ids.opening(sessionId);
    if (settled === undefined) return;
    const running = openings.get(instance) ?? new Set<Promise<void>>();
    openings.set(instance, running);
    running.add(settled);
    void settled.then(() => running.delete(settled));
  };
  const signInSettled = (instance: NativeInstance) => {
    if (login(instance).active()) throw signInChanging(instance);
  };
  /** Disposal refuses a native opening through the instance's ledger, in the tick the opening's entry would start. */
  const context = (instance: NativeInstance): AgentHostSessionContext => ({
    native: instance, store, capacity, idleTtlMs: limits.idleTtlMs, requestTimeoutMs: limits.requestTimeoutMs,
    interruptTimeoutMs: limits.interruptTimeoutMs ?? limits.requestTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS,
    assertOpenable: () => {
      assertActive();
      signInSettled(instance);
    },
    admitNative: () => signInSettled(instance),
    installRefusal: () => instance.ledger.disposing() ? disposedError() : login(instance).signingOut() ? signInChanging(instance) : undefined,
    forget: (sessionId, session) => ids.forget(sessionId, session),
    openBranch: ({ source, sessionId, workingDirectory, configuration }) => {
      if (!instance.branches) throw new TypeError(`Instance ${instance.instanceId} cannot branch sessions.`);
      return openNew(instance, {
        sessionId, workingDirectory, how: "branch", configure: async () => configuration,
        opening: (chosen, onBindingCreated) => ({ sessionId: parseAgentSessionId(sessionId), workingDirectory, configuration: chosen, source, onBindingCreated }),
      });
    },
  });
  /**
   * Runs in the tick the opening's native work finished, so disposal or a sign-out either sees the session or the opening
   * sees them: an opening admitted before a sign-out that finishes while it runs, or while it is unsettled, rolls back.
   */
  const install = ({ context: sessionContext, hold, live }: Opened) => {
    const refusal = sessionContext.installRefusal();
    if (refusal !== undefined) return { refused: refusal };
    sessionContext.native.installed(live.session);
    return createAgentHostSession(sessionContext, hold, live);
  };
  const discard = ({ context: sessionContext, live, hold, created, previous }: Opened, refusal: unknown) =>
    discardAgentHostLiveSession(sessionContext, live, refusal, created ? hold.record() : undefined,
      previous === undefined ? undefined : () => hold.handBack(previous));
  const openNew = async (instance: NativeInstance, session: NewSessionInput): Promise<AgentHostSession> => {
    const sessionId = parseAgentSessionId(session.sessionId);
    if (ids.claim(sessionId) !== null) throw hostError("agent_host_session_exists", `Session ${sessionId} is already open.`);
    const registered = await ids.open(sessionId, { install, discard, open: async (issuer): Promise<Opened> => {
      admitted(instance, sessionId);
      const sessionContext = { ...context(instance), issuer };
      const configuration = await session.configure();
      const opened = await openAgentHostLiveSession(sessionContext, {
        record: { sessionId, instanceId: instance.instanceId, providerKey: instance.capabilities.providerKey,
          workingDirectory: session.workingDirectory, configuration, ...(session.output === undefined ? {} : { resumable: false }) },
        how: session.how,
        opening: (onBindingCreated) => ({
          ...session.opening(configuration, onBindingCreated),
          ...(session.output === undefined ? {} : { output: session.output }),
        }),
      });
      return { context: sessionContext, ...opened, created: true };
    } });
    return registered.handle;
  };

  /**
   * Admission ends in the tick disposal begins: no session installs and no opening or turn starts natively after it,
   * and every other native call is aborted, including one admitted later. Every teardown starts together, so no owner
   * waits on another's, and each disposal retries the cleanup owners it inherits once. A fence any native failure
   * leaves rejects disposal at once, keeping the instance: teardowns still running stay owned, and the next disposal,
   * which the error's retry starts, joins them and retries every owner left. The registry goes only when every
   * instance's ledger is clean.
   */
  const disposeAll = async () => {
    const instances = native.all();
    const inherited = ids.fenced();
    const errors: unknown[] = [];
    let failed!: () => void;
    const failure = new Promise<void>((resolve) => { failed = resolve; });
    const report = (error: unknown) => {
      for (const each of isHostCleanup(error) ? error.errors : [error]) if (!errors.includes(each)) errors.push(each);
      failed();
    };
    const settle = (work: Promise<unknown>) => work.catch(report);
    const rejected = () => cleanupError([...errors], () => host.dispose());
    /**
     * An opening's native fence is reported once its opening has fenced the id, so the error's retry starts that whole
     * owner, and one an id's cleanup owner left is reported by that owner's own retry once it has settled, so the next
     * disposal retries anew; a sign-in fence is left to an authentication teardown that is recovering.
     */
    const reportFence = (instance: NativeInstance) => (fence: Fence) => {
      if (fence.kind === "sign_in" && logins.get(instance.instanceId)?.recovering() === true) return;
      if (fence.subject !== undefined && ids.isFenced(fence.subject)) return;
      const opening = fence.subject === undefined ? undefined : ids.opening(fence.subject);
      if (opening === undefined) report(fence.cleanup);
      else void opening.then(() => report(fence.cleanup));
    };
    const stopReporting = [ids.onFence(report), ...instances.map((instance) => instance.ledger.onFence(reportFence(instance)))];
    try {
      await Promise.race([failure, Promise.all([
        ...[...logins.values()].map((controller) => settle(controller.dispose())),
        ...ids.sessions().map((session) => settle(session.shutdown())),
        ...inherited.map((cleanup) => settle(cleanup.retryCleanup())),
        (async () => { for (let openings = ids.openings(); openings.length > 0; openings = ids.openings()) await Promise.allSettled(openings); })(),
      ])]);
      if (errors.length > 0) throw rejected();
      await Promise.race([failure, Promise.all(instances.map((instance) => instance.ledger.beginDisposal()()))]);
      for (const instance of instances) for (const fence of instance.ledger.fences()) report(fence.cleanup);
      if (errors.length === 0) await native.dispose().catch(report);
      if (errors.length > 0) throw rejected();
      disposedCleanly = true;
      for (const controller of logins.values()) controller.closeWatchers();
    } finally {
      for (const stop of stopReporting) stop();
    }
  };

  // ------------------------------------------------------------------------------------------------
  //                Host Operations
  // ------------------------------------------------------------------------------------------------

  const host: AgentHostWithAuthenticationMethods = Object.freeze({
    async openSession(open: Parameters<AgentHost["openSession"]>[0]) {
      const instance = requireInstance(open.instanceId);
      context(instance).assertOpenable();
      const sessionId = open.sessionId ?? `session:${globalThis.crypto.randomUUID()}`;
      const workingDirectory = open.cwd;
      const output = sessionOutput(instance, open.output);
      return openNew(instance, {
        sessionId, workingDirectory, how: "create", ...(output === undefined ? {} : { output }),
        configure: () => buildSessionConfiguration(instance, open.configuration),
        opening: (configuration, onBindingCreated) => ({ sessionId: parseAgentSessionId(sessionId), workingDirectory, configuration, onBindingCreated }),
      });
    },
    /** Takes the stored record over under a new owner, so a handle that held it before cannot change it any more. */
    async resumeSession(sessionId: string) {
      assertActive();
      const existing = ids.claim(sessionId);
      if (existing !== null) {
        existing.assertOpenable();
        return existing.handle;
      }
      const registered = await ids.open(sessionId, { install, discard, open: async (issuer): Promise<Opened> => {
        const stored = await store.load(sessionId);
        if (stored === null) throw hostError("agent_host_session_unknown", `No session ${JSON.stringify(sessionId)} is stored.`);
        const instance = requireInstance(stored.instanceId);
        if (instance.capabilities.providerKey !== stored.providerKey) {
          throw hostError("agent_host_session_unknown", `Session ${stored.sessionId} belongs to another provider.`);
        }
        const sessionContext = { ...context(instance), issuer };
        sessionContext.assertOpenable();
        assertHostSessionResumable(stored);
        admitted(instance, sessionId);
        const hold = createRecordHold(store, stored);
        const live = await returnOnFailure(hold, stored, async () => {
          await hold.claim();
          await hold.confirm();
          return resumeAgentHostLiveSession(sessionContext, hold.record());
        }, issuer);
        return { context: sessionContext, live, hold, created: false, previous: stored };
      } });
      return registered.handle;
    },
    async listConfiguration(instanceId: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      return readInstanceCatalog(requireInstance(instanceId), "read", signal);
    },
    async getAuthentication(instanceId: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      return login(requireInstance(instanceId)).read(signal);
    },
    async listAuthenticationMethods(instanceId: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      return requireInstance(instanceId).listLoginMethods(signal);
    },
    startAuthentication: async (instanceId: string, { flow, methodId }: Parameters<AgentHost["startAuthentication"]>[1]) =>
      login(requireInstance(instanceId)).start(flow, methodId),
    respondToAuthentication: async (instanceId: string, { flowId, input: data }: Parameters<AgentHost["respondToAuthentication"]>[1]) =>
      login(requireInstance(instanceId)).respond(flowId, data),
    cancelAuthentication: async (instanceId: string, flowId: string) => login(requireInstance(instanceId)).cancel(flowId),
    signOut: async (instanceId: string) => login(requireInstance(instanceId)).signOut(),
    watchAuthentication(instanceId: string, signal?: AbortSignal): AsyncIterable<AgentHostAuthenticationState> {
      return (async function* () {
        yield* login(requireInstance(instanceId)).watch(signal);
      })();
    },
    dispose() {
      if (disposedCleanly) return Promise.resolve();
      disposed = true;
      for (const instance of native.all()) instance.ledger.beginDisposal();
      disposal ??= disposeAll().finally(() => { disposal = null; });
      return disposal;
    },
  });
  return host;
}
