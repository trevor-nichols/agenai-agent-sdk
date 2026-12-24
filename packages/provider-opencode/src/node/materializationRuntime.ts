// ------------------------------------------------------------------------------------------------
//                materializationRuntime.ts - One provider session's OpenCode server, session and events - Dependencies: sessionBinding, sessionTree, teardown
// ------------------------------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';

import { AgentProviderSessionCleanupError } from '@agen-ai/agent-runtime';
import type { ProviderSessionIdentity } from '@agen-ai/provider-kit';

import { rethrowAfterCleanup } from './cleanup.js';
import { createOpenCodeCleanupOwner } from './cleanupOwner.js';
import { OPENCODE_FAILURE_EXIT_WAIT_MS } from './constants.js';
import { OpenCodeServerError } from './diagnostics.js';
import type { OpenCodeDisplay } from './displayText.js';
import { readOpenCodeEffectiveSettings, type OpenCodeEffectiveSettings } from './effectiveSettings.js';
import { createOpenCodeCredentialRefresh } from './credentialRefresh.js';
import { createOpenCodeEventRouter } from './eventRouter.js';
import { nativeRecord } from './events/types.js';
import type { OpenCodeIngressLimits } from './ingressQueue.js';
import { createOpenCodeTokenUsage, parseOpenCodeTokenTotals } from './events/usage.js';
import { openCodeBackgroundWrites, OpenCodeWriteCallers, type OpenCodeWriteOwner } from './joinedCalls.js';
import type { OpenCodeServer } from './nativeServer.js';
import type { OpenCodeRawText } from './raw.js';
import { replyToOpenCode } from './requests/reply.js';
import type { OpenCodeRequestReply } from './requests/types.js';
import type { OpenCodeServerLauncher } from './serverConnection.js';
import { createOpenCodeReadBudget, openCodeBudgetedClient } from './readBudget.js';
import { OPENCODE_SAVED_ACCOUNTS_ROUTE } from './savedAccounts.js';
import { openCodeFailsWithin } from './exitGrace.js';
import { untilOpenCodeStartAborted } from './serverHandshake.js';
import { bindOpenCodeSession, OpenCodeSessionRuntimeError } from './sessionBinding.js';
import type { OpenCodeEffectiveSettingsSource } from './settingsSource.js';
import { OPENCODE_ANCESTRY_UNREAD, openCodeSessionLookup, readOpenCodeResumedSession, reconcileOpenCodeRequests } from './sessionTree.js';
import { createOpenCodeTeardown, type OpenCodeExecutionSettled, type OpenCodeTeardown } from './teardown.js';
import type { OpenCodeHttpClient } from './transport/client.js';

import type { OpenCodeMaterialization, OpenCodeMaterializationRuntime, OpenCodeSessionMarker } from './materializationTypes.js';

export type { OpenCodeMaterialization, OpenCodeMaterializationRuntime, OpenCodeSessionMarker } from './materializationTypes.js';

type Materialization = OpenCodeMaterialization & { readonly server: OpenCodeServer; readonly teardown: OpenCodeTeardown };

// ------------------------------------------------------------------------------------------------
//                Runtime
// ------------------------------------------------------------------------------------------------

/**
 * One server (or attached connection) per provider session, started again for the next turn after it failed. A
 * failure OpenCode caused ends only this session's turn; the server reports it through the instance's failure reporter.
 */
export function createOpenCodeMaterializationRuntime(input: {
  readonly identity: ProviderSessionIdentity;
  readonly launch: OpenCodeServerLauncher;
  readonly display: OpenCodeDisplay;
  /** Every session on a spawned server is this provider session's; on an attached server, another root's sessions belong to other clients. */
  readonly server: 'spawned' | 'attached';
  readonly sessionMarker?: OpenCodeSessionMarker;
  readonly beginSettingsRead?: OpenCodeEffectiveSettingsSource['beginObservation'];
  /** A content-free warning the opening raises (an ancestry read past its budget). */
  readonly warn?: (reasonCode: string) => void;
  readonly ingressLimits?: OpenCodeIngressLimits;
}): OpenCodeMaterializationRuntime {
  let current: Materialization | undefined;
  let starting: Promise<OpenCodeMaterialization> | undefined;
  let stopped = false;
  const ending = new AbortController();
  let onExecutionSettled: OpenCodeExecutionSettled | undefined;
  /** Connections taken out of use whose teardown OpenCode has not confirmed; every stop and start settles them first. */
  const retained = new Set<Materialization>();
  /** A failed connection's own release and failure report; every later stop waits for it. */
  let releasing: Promise<void> | undefined;
  /** Every server's client it started: the writes each sent stay owed past its release. */
  const clients = new Set<OpenCodeHttpClient>();
  const cleanupWrites = new OpenCodeWriteCallers();
  type CleanupWait = { signal: AbortSignal; owner: OpenCodeWriteOwner; passes: Set<() => void> };
  const cleanupWaits = new Set<CleanupWait>();
  function beginWithdrawals(wait: CleanupWait, materialization: Materialization) {
    if (!wait.signal.aborted) wait.passes.add(materialization.teardown.beginWithdrawals(wait.owner, wait.signal));
  }
  // The runtime's end, on the one cleanup owner: no start begins after it, and one in flight ends with it.
  const ended = createOpenCodeCleanupOwner({ join: 'attempt', start: () => ({ done: Promise.resolve() }),
    announce: () => {
      stopped = true;
      if (!ending.signal.aborted) ending.abort();
    } });

  async function start(request: Parameters<OpenCodeMaterializationRuntime['ensureStarted']>[0]): Promise<OpenCodeMaterialization> {
    const usage = createOpenCodeTokenUsage();
    const launched: { client?: OpenCodeHttpClient } = {};
    // OpenCode can say its catalog changed while the server is still starting, before its client is in hand.
    const started = Promise.withResolvers<Pick<OpenCodeServer, 'client' | 'closed' | 'requestTimeoutMs'>>();
    void started.promise.catch(() => undefined);
    const credentials = createOpenCodeCredentialRefresh(input.display.credentials, started.promise);
    const router = createOpenCodeEventRouter({
      observe(event, sessionId) {
        if (event.type === 'session.usage.updated') {
          const totals = parseOpenCodeTokenTotals(event.data.tokens);
          if (totals) usage.observeSession(sessionId, totals);
        } else if (event.type === 'session.step.ended') usage.observeModelCall();
      },
      ...(input.ingressLimits ? { ingressLimits: input.ingressLimits } : {}),
      server: input.server,
      lookup: (sessionId) => (launched.client ? openCodeSessionLookup(launched.client)(sessionId) : Promise.resolve(undefined)),
      refreshed: credentials.refreshed,
      overflowed: credentials.overflowed,
      refreshRoute: credentials.refreshRoute,
      onDescendant(sessionId, descendant) {
        // Work a subagent did before this server started was reported by earlier servers.
        const totals = parseOpenCodeTokenTotals(descendant.tokens);
        if (totals) usage.setBaseline(sessionId, totals);
      },
    });
    const stopListening = credentials.tell(router);
    const server = await input.launch({ onEvent: router.onEvent, holdScope: credentials.scope, ...(request.signal ? { signal: request.signal } : {}) }).catch((error: unknown) => {
      stopListening();
      started.reject(error);
      throw error;
    });
    launched.client = server.client;
    clients.add(server.client);
    started.resolve(server);
    let effective!: OpenCodeEffectiveSettings;
    /** Reads begun, and the latest begun whose catalogs are kept: one that ends after a later one keeps nothing. */
    const reads = { begun: 0, kept: 0 };
    const refreshSettings = async (signal?: AbortSignal, budget = createOpenCodeReadBudget(server.requestTimeoutMs)) => {
      const begun = ++reads.begun;
      const observe = input.beginSettingsRead?.();
      const read = await readOpenCodeEffectiveSettings({ client: openCodeBudgetedClient(server.client, budget), display: input.display, budget,
        ...(signal ? { signal } : {}), ...(server.version ? { version: server.version } : {}),
        ...(server.stateDirectory ? { stateDirectory: server.stateDirectory } : {}) });
      // Catalogs unread because their server failed meanwhile (its exit, say) are that failure, which it reports once.
      if (read.unreachable && await openCodeFailsWithin(server.failure, server.closed, budget.remainingMs())) throw new OpenCodeServerError('opencode_server_failed');
      if (begun < reads.kept) return effective;
      reads.kept = begun;
      effective = read;
      if (read.unread) input.warn?.('opencode_catalog_read_late');
      observe?.(effective);
      return effective;
    };
    let mcpServers: readonly OpenCodeRawText[] = [];
    const refreshMcpServers = async (signal?: AbortSignal, budget = createOpenCodeReadBudget(server.requestTimeoutMs)) => {
      const list = nativeRecord(await openCodeBudgetedClient(server.client, budget).request({ operation: 'mcp.list', method: 'GET', path: '/api/mcp',
        located: true, ...(signal ? { signal } : {}) }).catch(() => undefined))?.data;
      mcpServers = Array.isArray(list) ? list.map((entry) => nativeRecord(entry)?.name).filter((name): name is OpenCodeRawText => typeof name === 'string') : mcpServers;
    };
    try {
      // Opening waits, like OpenCode's handshake, for the provider's learning reads within one budget, counted from the first
      // of them: its configuration and the files it names, its catalogs, its MCP servers and, for a session it resumes, the
      // subagents. The reads the native operation needs (a resumed session's record, a creation) keep OpenCode's ordinary
      // request timeout. Nothing else reaches OpenCode before them; a close, a dispose, an interrupt or the caller's abort
      // ends the wait at once, and nothing more is sent or committed.
      const reads = openCodeBudgetedClient(server.client, server.budget);
      const resumed = request.nativeSessionId === null ? undefined
        : readOpenCodeResumedSession({ native: server.client, learning: reads }, request.nativeSessionId, router, server.client.directory, request.signal);
      const [, , , found] = await untilOpenCodeStartAborted(Promise.all([refreshMcpServers(request.signal, server.budget),
        refreshSettings(request.signal, server.budget), server.learned, resumed]), [request.signal]);
      if (found && !found.ancestry) {
        input.warn?.('opencode_ancestry_read_late');
        router.notice(OPENCODE_ANCESTRY_UNREAD);
      }
      const { nativeSessionId, session } = await bindOpenCodeSession({ ...request, server, identity: input.identity,
        ...(input.sessionMarker ? { marker: input.sessionMarker } : {}), ...(found?.session ? { resumed: found.session } : {}) });
      const teardown = createOpenCodeTeardown({ client: server.client, nativeSessionId, owned: server.owned, router, stopped: server.closed, cleanupWrites,
        lookup: openCodeSessionLookup(server.client), ...(input.warn ? { warn: input.warn } : {}), onExecutionSettled: (sessionId, evidence) => onExecutionSettled?.(sessionId, evidence),
        reconcile: (strict, owner) => reconcileOpenCodeRequests(server.client, router,
          (target, answer) => replyToOpenCode(server.client, router, target, answer, undefined, owner), strict),
        async release() {
          discharge?.();
          stopListening();
          await server.stop();
          router.close();
        } });
      const baseline = parseOpenCodeTokenTotals(session?.tokens);
      if (baseline) usage.setBaseline(nativeSessionId, baseline);
      router.bindRoot(nativeSessionId, server.client.directory);
      const materialization: Materialization = Object.freeze({
        revision: randomBytes(8).toString('hex'),
        nativeSessionId,
        workspace: server.workspace,
        client: server.client,
        owned: server.owned,
        inbox: teardown,
        interrupt: teardown.interrupt,
        activeSessions: teardown.activeSessions,
        version: server.version,
        usage,
        router,
        server,
        teardown,
        effective: () => effective,
        refreshSettings,
        mcpServers: () => mcpServers,
        refreshMcpServers,
        refreshSavedAccounts: () => credentials.refreshRoute(OPENCODE_SAVED_ACCOUNTS_ROUTE),
        attach: router.attach,
        reply: (target: Parameters<OpenCodeMaterialization['reply']>[0], reply: OpenCodeRequestReply, admit: (() => void) | undefined,
          owner: OpenCodeWriteOwner) => replyToOpenCode(server.client, router, target, reply, admit, owner),
        descendant: (sessionId: string) => router.descendant(sessionId),
        assertAlive: () => server.assertAlive(),
        ended: server.ended,
        keep: server.keep,
        async lost() {
          try { server.assertAlive(); } catch { return true; }
          return openCodeFailsWithin(server.failure, server.closed, OPENCODE_FAILURE_EXIT_WAIT_MS);
        },
      });
      if (stopped) throw new OpenCodeSessionRuntimeError('opencode_session_closed');
      if (request.signal?.aborted) throw new OpenCodeServerError('opencode_server_start_aborted');
      // From here the session's teardown is the connection's to settle before it is released, whoever stops it.
      const discharge = server.oblige?.(() => teardown.settle(undefined, openCodeBackgroundWrites));
      current = materialization;
      for (const wait of cleanupWaits) beginWithdrawals(wait, materialization);
      void server.failure.then((error) => {
        router.fail(error);
        retain(materialization);
        releasing = settle(materialization, undefined, openCodeBackgroundWrites).catch(() => undefined);
      });
      return materialization;
    } catch (error) {
      return rethrowAfterCleanup(error, async () => {
        stopListening();
        await server.stop();
        router.close();
      });
    }
  }

  function retain(materialization: Materialization): void {
    if (current === materialization) current = undefined;
    retained.add(materialization);
  }

  async function settle(materialization: Materialization, signal: AbortSignal | undefined, owner: OpenCodeWriteOwner): Promise<void> {
    await materialization.teardown.settle(signal, owner);
    retained.delete(materialization);
  }

  /** Starts whose own cleanup failed (a server not confirmed stopped): each later stop, start and disposal retries them. */
  const orphans = new Set<() => Promise<void>>();
  const retryOrphan = async (retry: () => Promise<void>) => {
    await retry();
    orphans.delete(retry);
  };

  /** Every retained connection and failed start is tried; the first failure is rethrown and the unsettled ones stay. */
  async function settleRetained(signal: AbortSignal | undefined, owner: OpenCodeWriteOwner): Promise<void> {
    const results = await Promise.allSettled([...[...retained].map((materialization) => settle(materialization, signal, owner)), ...[...orphans].map(retryOrphan)]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async function stopCurrent(revision: string | undefined, signal: AbortSignal | undefined, owner: OpenCodeWriteOwner): Promise<void> {
    await releasing?.catch(() => undefined);
    if (current && (revision === undefined || current.revision === revision)) retain(current);
    await settleRetained(signal, owner);
  }

  return Object.freeze<OpenCodeMaterializationRuntime>({
    current: () => current,
    onExecutionSettled(listener) { onExecutionSettled = listener; },
    async ensureStarted(request) {
      if (stopped) throw new OpenCodeSessionRuntimeError('opencode_session_closed');
      if (current) return current;
      if (starting) return starting;
      // A start disposal interrupts ends with it, its server stopped.
      const signal = request.signal ? AbortSignal.any([request.signal, ending.signal]) : ending.signal;
      // OpenCode would run work a released connection left in its inbox together with the next prompt. A failed
      // connection's own release may still be asking OpenCode; the start waits for it, then asks again itself.
      const attempt = Promise.resolve(releasing).then(() => settleRetained(undefined, openCodeBackgroundWrites)).then(() => start({ ...request, signal })).catch((error: unknown) => {
        // Whoever joined this start may drop its error; its cleanup stays the runtime's to retry.
        if (error instanceof AgentProviderSessionCleanupError) orphans.add(() => error.retryCleanup());
        throw error;
      }).finally(() => { starting = undefined; });
      starting = attempt;
      return attempt;
    },
    stopCurrent,
    server: input.server,
    cleanupWrites,
    observeCleanup(signal, outcome) {
      // Its withdrawals are every close's and disposal's of this session: one still waiting receives them (joint owners).
      const pass = new OpenCodeWriteCallers();
      pass.include(cleanupWrites);
      const waits = [cleanupWrites.observation(outcome), pass.observation(outcome)];
      const wait: CleanupWait = { signal, owner: pass, passes: new Set() };
      cleanupWaits.add(wait);
      for (const materialization of [...(current ? [current] : []), ...retained]) beginWithdrawals(wait, materialization);
      const end = (departed: boolean, reason?: unknown) => {
        cleanupWaits.delete(wait);
        for (const leave of waits) departed ? leave.depart(reason) : leave();
        for (const finish of wait.passes) finish();
      };
      return Object.assign(() => end(false), { depart: (reason?: unknown) => end(true, reason), receive: () => { for (const leave of waits) leave.receive(); } });
    },
    owed() {
      const owing = [...clients].map((client) => client.owed());
      return { operations: owing.flatMap(({ operations }) => operations), settled: Promise.all(owing.map(({ settled }) => settled)).then(() => undefined) };
    },
    async dispose(signal, owner) {
      await ended.attempt();
      await starting?.catch(() => undefined);
      await stopCurrent(undefined, signal, owner);
    },
  });
}
