// ------------------------------------------------------------------------------------------------
//                adapter.ts - The managed Codex app-server adapter: sessions, branching and login
// ------------------------------------------------------------------------------------------------

import { callCodexApplication } from './applicationCallbacks.js';
import { parseAgentSessionOpenInput, type AgentSessionBinding, type AgentSessionBranchSource, type AgentSessionOpenInput } from '@agen-ai/agent-protocol';
import type { AgentProviderAdapter, AgentProviderSessionContext } from '@agen-ai/agent-runtime';

import { createProviderSessionBinding } from '@agen-ai/provider-kit';
import type { CodexProviderAdapterOptions, ManagedCodexProviderAdapter } from './adapter/contracts.js';
import { waitForCodexCaller } from './client/joinedCall.js';
import { createCodexLoginFlow } from './authentication/loginFlow.js';
import { assertCodexSessionConfiguration } from './configurationCatalog.js';
import { resolveCodexWorkingDirectory } from './permissionProfile.js';
import { createCodexProviderSession } from './providerSession.js';
import { createCodexBranching } from './session/branching.js';
import { createCodexClientResources } from './session/clients.js';
import { createCodexSessionMaterializer } from './session/materialization.js';
import { createCodexSessionOwner } from './session/sessionOwner.js';
import { createCodexSessionObservations } from './session/observations.js';
import { DEFAULT_CODEX_PROCESS_START_TIMEOUT_MS } from './transportFactory.js';

/** Codex runs in the session's own directory, resolved once so every path Codex reports is relative to it. */
async function withResolvedWorkingDirectory<Context extends AgentProviderSessionContext>(context: Context): Promise<Context> {
  const workingDirectory = await resolveCodexWorkingDirectory(context.workingDirectory);
  return workingDirectory === context.workingDirectory ? context : { ...context, workingDirectory };
}

/** Direct driver calls can bypass Agent Host's snapshot. Retain only the parsed identities and selections across awaits. */
function snapshotOpening<Context extends AgentProviderSessionContext & {
  readonly binding?: AgentSessionBinding;
  readonly source?: AgentSessionBranchSource;
}>(operation: AgentSessionOpenInput['operation'], input: Context): Context {
  const context = { ...input };
  const parsed = parseAgentSessionOpenInput({
    operation, sessionId: context.sessionId, configuration: context.configuration,
    ...(operation === 'resume' && { binding: context.binding }),
    ...(operation === 'branch' && { source: context.source }),
  });
  return Object.freeze({
    ...context, sessionId: parsed.sessionId, configuration: parsed.configuration,
    ...(parsed.operation === 'resume' && { binding: parsed.binding }),
    ...(parsed.operation === 'branch' && { source: parsed.source }),
  });
}

export function createManagedCodexAppServerProviderAdapter(
  options: CodexProviderAdapterOptions,
): ManagedCodexProviderAdapter {
  const now = options.now ?? (() => new Date());
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_CODEX_PROCESS_START_TIMEOUT_MS;
  const effectiveSettings = () => options.effectiveSettings?.();
  const authMode = options.authMode;
  const clients = createCodexClientResources({
    instanceId: options.identity.instanceId,
    environment: options.environment,
    sessionEnvironmentSource: options.sessionEnvironmentSource,
    homes: options.homes,
    now,
    transportFactory: options.transportFactory,
    clientInfo: options.clientInfo,
    display: options.display,
    ...(options.disposalWaiters === undefined ? {} : { disposalWaiters: options.disposalWaiters }),
    ...(options.captureAccountQuotaNotification === undefined
      ? {}
      : { captureAccountQuotaNotification: options.captureAccountQuotaNotification }),
  });
  const login = options.login === undefined ? null : createCodexLoginFlow({
    ...options.login,
    homes: options.homes,
    createLoginClient: clients.createLoginClient,
    closeClient: clients.closeClient,
    ...(options.onFailure === undefined ? {} : { onFailure: options.onFailure }),
    ...(options.disposalWaiters === undefined ? {} : { disposalWaiters: options.disposalWaiters }),
    now,
  });
  const materializeCodexSession = createCodexSessionMaterializer({
    instanceId: options.identity.instanceId,
    authMode,
    clients,
    now,
    requestTimeoutMs,
    structuredOutput: true,
    serviceName: options.clientInfo.name,
  });

  const { claimVerification } = options;
  async function prepareSession<Context extends AgentProviderSessionContext>(requested: Context) {
    assertCodexSessionConfiguration(requested.configuration);
    const { signal } = requested;
    signal?.throwIfAborted();
    const resolve = () => waitForCodexCaller(withResolvedWorkingDirectory(requested), signal);
    // Claim before starting a readiness probe. Ordinary sessions keep their original readiness-first order.
    const resolved = claimVerification ? await resolve() : undefined;
    const owner = createCodexSessionOwner(claimVerification !== undefined);
    const verification = resolved && claimVerification?.(resolved, () => owner.state() === 'closing' && owner.openingAdopted());
    signal?.throwIfAborted();
    const readiness = await options.homes.readiness(async () => options.readinessCheck(signal), signal);
    if (readiness.status !== 'ready') throw new Error(readiness.reason?.code ?? `codex_readiness_${readiness.status}`);
    const context = resolved ?? await resolve();
    const settings = verification?.effectiveSettings ?? effectiveSettings;
    const observations = createCodexSessionObservations(owner, settings, options.display, verification);
    return { context, observations, effectiveSettings: settings };
  }

  const openSession = async (
    requestedContext: AgentProviderSessionContext,
    requestedBinding?: AgentSessionBinding,
    onProviderThreadCreated?: (providerThreadId: string) => void,
  ) => {
    const { context, observations, effectiveSettings: settings } = await prepareSession(requestedContext);
    return createCodexProviderSession({
      context,
      effectiveSettings: settings,
      observations,
      providerConversationId:
        requestedBinding?.conversationId ?? null,
      ...(onProviderThreadCreated
        ? { onProviderConversationCreated: onProviderThreadCreated }
        : {}),
      materialize: ({
        providerConversationId,
        onProviderConversationCreated,
        signal,
      }, configuration) =>
        materializeCodexSession(
          { ...context, configuration, signal },
          providerConversationId,
          observations,
          onProviderConversationCreated,
        ),
      closeClient: clients.closeClient,
      stopProcess: clients.stopProcess,
      joinSessionStops: clients.joinSessionStops,
      joinClose: clients.joinClose,
      ...(options.managedContent === undefined ? {} : { managedContent: options.managedContent }),
      ...(options.onFailure === undefined ? {} : { onFailure: options.onFailure }),
      requestTimeoutMs,
      now,
    });
  };

  const branchSession = createCodexBranching({
    instanceId: options.identity.instanceId,
    clients,
    materializeSession: materializeCodexSession,
    prepareSession,
    ...(options.managedContent === undefined ? {} : { managedContent: options.managedContent }),
    ...(options.onFailure === undefined ? {} : { onFailure: options.onFailure }),
    now,
    requestTimeoutMs,
    structuredOutput: true,
  });

  const adapter: AgentProviderAdapter = {
    createSession: async (input) => {
      const context = claimVerification ? snapshotOpening('create', input) : input;
      return openSession(
        context,
        undefined,
        (providerThreadId) =>
          callCodexApplication(() => context.onBindingCreated(
            createProviderSessionBinding({
              conversationId: providerThreadId,
            }),
          )),
      );
    },
    resumption: {
      kind: 'supported',
      resumeSession: async (input) => {
        const context = claimVerification ? snapshotOpening('resume', input) : input;
        return openSession(context, context.binding);
      },
    },
    branching: {
      kind: "through_turn",
      branchSession: async (input) => branchSession(claimVerification ? snapshotOpening('branch', input) : input),
    },
    authentication: login?.authentication ?? { kind: 'unsupported' },
  };

  /** The disposal's failed client stops, which the seal judges once it joined every close admitted meanwhile. */
  let stopsFailed: { readonly reason: unknown } | undefined;
  return {
    adapter: Object.freeze(adapter),
    async dispose() {
      // The active login's own end and every client's stop start at once; the login's process is its own until it ends.
      const ending = Promise.resolve().then(() => login?.dispose());
      const [loginEnd, stops] = await Promise.allSettled([ending, clients.dispose(ending)]);
      stopsFailed = stops.status === 'rejected' ? { reason: stops.reason } : undefined;
      if (loginEnd.status === 'rejected') throw loginEnd.reason;
    },
    async seal() {
      const ended = await clients.seal();
      const failed = stopsFailed;
      stopsFailed = undefined;
      // A failed stop a close's retry undid before admission ended is owed to no one; one still owned fails the seal.
      if (!ended && failed) throw failed.reason;
      return ended;
    },
  };
}
