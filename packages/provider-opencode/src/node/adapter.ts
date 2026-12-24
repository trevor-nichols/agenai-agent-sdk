// ------------------------------------------------------------------------------------------------
//                adapter.ts - OpenCode provider adapter: create and resume native OpenCode sessions
// ------------------------------------------------------------------------------------------------

import type { AgentManagedContentCatalog } from '@agen-ai/agent-protocol';
import type {
  AgentProviderAdapter,
  AgentProviderAuthentication,
  AgentProviderReadiness,
  AgentProviderSession,
  AgentProviderSessionContext,
  AgentSessionBindingCreatedObserver,
} from '@agen-ai/agent-runtime';
import { createProviderSessionBinding, createProviderSessionIdentity, type ProviderIdentity } from '@agen-ai/provider-kit';

import { rethrowFailedOpening } from './cleanup.js';
import { createOpenCodeCleanupOwner } from './cleanupOwner.js';
import { OPENCODE_BACKGROUND_SERVICE_PROTECTION, OpenCodeServerError } from './diagnostics.js';
import type { OpenCodeDisplay } from './displayText.js';
import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';
import type { OpenCodeForkSource } from './fork.js';
import type { OpenCodeIngressLimits } from './ingressQueue.js';
import { observeOpenCodeApplication } from './applicationCallbacks.js';
import { openCodeCallerWait, OpenCodeWriteCallers, type OpenCodeWriteOwner } from './joinedCalls.js';
import { createOpenCodeMaterializationRuntime, type OpenCodeSessionMarker } from './materializationRuntime.js';
import { createOpenCodeProviderSession } from './providerSession.js';
import { OPENCODE_CLOSE_DEADLINE_MS } from './sessionOwner.js';
import type { OpenCodeEffectiveSettingsSource } from './settingsSource.js';
import { OpenCodeTeardownError } from './teardown.js';

/** A close failure that leaves work owed past its deadline, for a retry or a disposal to wait on. */
const owed = (error: unknown) => error instanceof OpenCodeTeardownError && error.reasonCode === 'opencode_close_deadline_exceeded';
/** A server OpenCode would not stop: the instance's registry stops it again and reports what it cannot. */
const stopFailed = (error: unknown): boolean => (error instanceof OpenCodeServerError && error.reasonCode === 'opencode_process_termination_failed')
  || (error instanceof Error && error.cause !== undefined && error.cause !== error && stopFailed(error.cause));
import type { OpenCodeServerConnection } from './serverConnection.js';
import { resolveSessionWorkingDirectory } from './workingDirectory.js';

export interface CreateOpenCodeProviderAdapterInput {
  readonly identity: ProviderIdentity;
  readonly connection: OpenCodeServerConnection;
  readonly readinessCheck: (signal?: AbortSignal) => Promise<AgentProviderReadiness>;
  readonly effectiveSettings: () => OpenCodeEffectiveSettings | undefined;
  readonly display: OpenCodeDisplay;
  readonly authentication: AgentProviderAuthentication;
  readonly sessionMarker?: OpenCodeSessionMarker;
  readonly managedContent?: AgentManagedContentCatalog;
  readonly beginSettingsRead?: OpenCodeEffectiveSettingsSource['beginObservation'];
  /** A content-free warning an opening raises. */
  readonly warn?: (reasonCode: string) => void;
  readonly now?: () => Date;
  readonly ingressLimits?: OpenCodeIngressLimits;
  /** Each session's close deadline for reopening OpenCode and putting settings back. */
  readonly closeDeadlineMs?: number;
  /** Told of every opening and close attempt, which may start a server until it settles (`serverRegistry.ts`). */
  readonly acquiring?: (work: Promise<unknown>) => void;
}

/** OpenCode cannot run at all; a missing login is OpenCode's to report, since it also lists models usable without one. */
const UNRUNNABLE = new Set<AgentProviderReadiness['status']>(['missing_executable', 'unavailable']);

/** One opening, registered before anything is awaited: what disposal stops and aborts. */
interface Stage {
  stopped: boolean;
  readonly signal: AbortSignal;
  runtime?: ReturnType<typeof createOpenCodeMaterializationRuntime>;
  readonly dispose: () => Promise<void>;
}

interface OwnedSession {
  readonly close: ReturnType<typeof createOpenCodeProviderSession>['close'];
  readonly closeWork: ReturnType<typeof createOpenCodeProviderSession>['closeWork'];
  readonly runtime: ReturnType<typeof createOpenCodeMaterializationRuntime>;
}

/** Sessions OpenCode holds in its own database; the provider keeps only the binding. */
export function createOpenCodeProviderAdapter(input: CreateOpenCodeProviderAdapterInput): {
  readonly adapter: AgentProviderAdapter;
  readonly dispose: (signal?: AbortSignal) => Promise<void>;
  readonly owed: () => readonly string[];
  readonly observeDisposal: (signal: AbortSignal) => () => void;
} {
  const owned = new Map<AgentProviderSession, OwnedSession>();
  /** Sessions still opening: disposal stops their start too. */
  const opening = new Set<Stage>();
  const openingDisposal = new OpenCodeWriteCallers();
  let disposed = false;
  let launches = 0;
  const now = input.now ?? (() => new Date());

  async function open(
    context: AgentProviderSessionContext,
    nativeSessionId: string | null,
    onBindingCreated?: AgentSessionBindingCreatedObserver,
    fork?: OpenCodeForkSource,
  ): Promise<AgentProviderSession> {
    if (disposed) throw new Error('opencode_adapter_disposed');
    if (context.signal?.aborted) throw new OpenCodeServerError('opencode_server_start_aborted');
    // Registered before anything is awaited: disposal stops the opening at every stage, before OpenCode is launched too,
    // and aborts whatever it has in flight.
    const ending = new AbortController();
    // The opening's stop, on the one cleanup owner: it ends what the opening has in flight, then its runtime, and completes
    // once every write the opening sent settled (item 7).
    const stopper = createOpenCodeCleanupOwner({ join: 'work',
      announce: () => {
        stage.stopped = true;
        if (!ending.signal.aborted) ending.abort();
      },
      start: () => ({ done: (async () => {
        const runtime = stage.runtime;
        await runtime?.dispose(undefined, runtime.cleanupWrites);
        await runtime?.owed().settled;
      })() }) });
    const stage: Stage = {
      stopped: false,
      signal: context.signal ? AbortSignal.any([context.signal, ending.signal]) : ending.signal,
      dispose: () => stopper.attempt(),
    };
    opening.add(stage);
    const callers = new OpenCodeWriteCallers();
    callers.include(openingDisposal);
    const leave = callers.wait(context.signal);
    const opened = openStarted(stage, context, nativeSessionId, callers, onBindingCreated, fork);
    input.acquiring?.(opened);
    // Disposal's until the opening and its cleanup settle; its caller's abort ends only the caller's wait.
    void opened.then(() => undefined, () => undefined).finally(() => opening.delete(stage));
    return openCodeCallerWait(opened, context.signal, () => {
      throw new OpenCodeServerError('opencode_server_start_aborted');
    }, leave);
  }

  async function openStarted(
    stage: Stage,
    context: AgentProviderSessionContext,
    nativeSessionId: string | null,
    owner: OpenCodeWriteOwner,
    onBindingCreated?: AgentSessionBindingCreatedObserver,
    fork?: OpenCodeForkSource,
  ): Promise<AgentProviderSession> {
    const workspace = await resolveSessionWorkingDirectory(context.workingDirectory);
    const live = () => {
      if (stage.stopped) throw new Error('opencode_adapter_disposed');
      if (stage.signal.aborted) throw new OpenCodeServerError('opencode_server_start_aborted');
    };
    live();
    const readiness = await input.readinessCheck(stage.signal).catch((error: unknown) => {
      live();
      throw error;
    });
    live();
    if (UNRUNNABLE.has(readiness.status)) throw new Error('opencode_provider_unavailable');
    const identity = createProviderSessionIdentity({ instanceId: input.identity.instanceId, sessionId: context.sessionId });
    const runtime = createOpenCodeMaterializationRuntime({
      identity,
      launch: (launch) => { launches += 1; return input.connection.launcher(workspace, `session:${context.sessionId}:${launches}`)(launch); },
      display: input.display,
      ...(input.ingressLimits ? { ingressLimits: input.ingressLimits } : {}),
      server: input.connection.mode === 'spawn' ? 'spawned' : 'attached',
      ...(input.sessionMarker ? { sessionMarker: input.sessionMarker } : {}),
      ...(input.beginSettingsRead ? { beginSettingsRead: input.beginSettingsRead } : {}),
      ...(input.warn ? { warn: input.warn } : {}),
    });
    stage.runtime = runtime;
    try {
      const started = await runtime.ensureStarted(nativeSessionId !== null ? { nativeSessionId, signal: stage.signal } : {
        nativeSessionId, owner, ...(fork ? { fork } : {}), signal: stage.signal,
        ...(onBindingCreated ? { onSessionCreated: (id: string) => {
          void observeOpenCodeApplication(() => onBindingCreated(createProviderSessionBinding({ conversationId: id })), input.warn);
        } } : {}),
      });
      const { session, close, closeWork } = createOpenCodeProviderSession({
        context, nativeSessionId: started.nativeSessionId, runtime, effectiveSettings: input.effectiveSettings,
        display: input.display, ...(input.managedContent ? { managedContent: input.managedContent } : {}), now,
        ...(input.warn ? { warn: input.warn } : {}), ...(input.closeDeadlineMs ? { closeDeadlineMs: input.closeDeadlineMs } : {}),
      });
      // A session whose close OpenCode did not confirm stays owned, so disposal closes it again. Its servers are the
      // instance's registry's until each exited, past close's deadline too, and the instance's disposal waits for them.
      const closeTracked: OwnedSession['close'] = async (request, source) => {
        // Until it settles, the attempt may start a server to reach its session (`closeReach.ts`).
        const attempt = close(request, source);
        input.acquiring?.(attempt);
        await attempt;
        owned.delete(retained);
      };
      const retained = Object.freeze<AgentProviderSession>({ ...session, close: (request) => closeTracked(request) });
      if (stage.stopped) throw new Error('opencode_adapter_disposed');
      // A session its caller stopped waiting for is never handed over: its opening fails, and its cleanup stops it.
      live();
      owned.set(retained, { close: closeTracked, closeWork, runtime });
      input.warn?.(OPENCODE_BACKGROUND_SERVICE_PROTECTION.reasonCode);
      return retained;
    } catch (error) {
      // Its cleanup completes only once every write it sent settled: a create whose answer was lost stays owed (item 7).
      return rethrowFailedOpening(error, async () => {
        await runtime.dispose(undefined, owner);
        await runtime.owed().settled;
      }, context, input.closeDeadlineMs ?? OPENCODE_CLOSE_DEADLINE_MS, () => runtime.owed().operations);
    }
  }

  const adapter = Object.freeze({
    createSession: (context) => open(context, null, context.onBindingCreated),
    resumption: { kind: 'supported', resumeSession: (context) => open(context, context.binding.conversationId) },
    // OpenCode's own fork, through the turn whose prompt the application's history anchor names.
    branching: { kind: 'through_turn', branchSession: (context) => open(context, null, context.onBindingCreated,
      { sessionId: context.source.binding.conversationId, anchor: context.source.throughTurn.historyAnchor }) },
    authentication: input.authentication,
  } satisfies AgentProviderAdapter);
  return Object.freeze({
    adapter,
    /** The writes the openings still running sent that are still owed, by operation. */
    owed: (): readonly string[] => [...opening].flatMap((stage) => stage.runtime?.owed().operations ?? []),
    observeDisposal(signal: AbortSignal) {
      const runtimes = new Set([...owned.values(), ...opening].map(({ runtime }) => runtime));
      const waits = [...runtimes].flatMap((runtime) => runtime ? [runtime.observeCleanup(signal)] : []);
      waits.push(openingDisposal.observation());
      return () => { for (const leave of waits) leave(); };
    },
    /**
     * Closes every session still owned, a close the application asked meanwhile joined (one attempt and its work per
     * session), and waits for a close owed past its own deadline until its work ends or `signal` (disposal's deadline).
     */
    async dispose(signal?: AbortSignal) {
      disposed = true;
      const closed = async ([session, cleanup]: [AgentProviderSession, OwnedSession]) => {
        try {
          await cleanup.close({ reason: 'shutdown' }, 'disposal');
        } catch (error) {
          if (stopFailed(error)) return;
          // Owed past close's own deadline: disposal waits for that same work to end, until its own deadline.
          const work = signal && owed(error) ? cleanup.closeWork() : undefined;
          if (!work) throw error;
          await openCodeCallerWait(work.catch((failure: unknown) => { if (!stopFailed(failure)) throw failure; }),
            signal, () => { throw error; });
          owned.delete(session);
        }
      };
      const results = await Promise.allSettled([...[...owned].map(closed), ...[...opening].map((stage) => stage.dispose())]);
      const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
      if (failures.length) throw new AggregateError(failures, 'OpenCode adapter cleanup failed.');
    },
  });
}
