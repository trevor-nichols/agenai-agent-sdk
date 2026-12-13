import { callCodexApplication } from '../applicationCallbacks.js';
import type { AgentManagedContentCatalog } from '@agen-ai/agent-protocol';
import type { AgentProviderBranchSessionInput, AgentProviderReadiness, MaybePromise } from '@agen-ai/agent-runtime';

import { createProviderSessionBinding } from '@agen-ai/provider-kit';
import { CodexAppServerRequestError } from '../client.js';
import { codexMethodUnoffered, CodexUnsupportedError } from '../client/unoffered.js';
import { createCodexCallWaiters, waitForCodexCaller } from '../client/joinedCall.js';
import { assertCodexSessionConfiguration } from '../configurationCatalog.js';
import type { CodexProcessFailureObserver } from '../diagnostics.js';
import type { CodexDisplay } from '../displayText.js';
import type { CodexEffectiveSettings } from '../effectiveSettings.js';
import { createCodexProviderSession, createCodexSessionMaterialization } from '../providerSession.js';
import { parseCodexForkedThreadIdentity, parseCodexThreadHistory, verifyCodexThreadBranch } from '../threadHistory.js';
import type { CodexTurnDependencies } from '../turn/contracts.js';
import type { CodexClientResources } from './clients.js';
import type { createCodexSessionMaterializer } from './materialization.js';
import { createCodexSessionObservations } from './observations.js';
import { failOpening } from './openingCleanup.js';

export function createCodexBranching(options: CodexTurnDependencies & {
  readonly effectiveSettings: () => CodexEffectiveSettings | undefined;
  readonly clients: Pick<CodexClientResources,
    'createSessionClient' | 'createSessionEnvironment' | 'closeClient' | 'stopProcess' | 'joinSessionStops' | 'joinClose'
  >;
  readonly materializeSession: ReturnType<typeof createCodexSessionMaterializer>;
  readonly checkReadiness: () => MaybePromise<AgentProviderReadiness>;
  readonly resolveContext: (context: AgentProviderBranchSessionInput) => Promise<AgentProviderBranchSessionInput>;
  readonly display: CodexDisplay;
  readonly managedContent?: AgentManagedContentCatalog;
  readonly onFailure?: CodexProcessFailureObserver;
}) {
  const checkReadiness = options.checkReadiness;
  const materializeCodexSession = options.materializeSession;
  const {
    createSessionClient, createSessionEnvironment, closeClient: closeTrackedClient, stopProcess, joinSessionStops, joinClose,
  } = options.clients;

  const branchSession = async (
    requestedContext: AgentProviderBranchSessionInput,
  ) => {
    assertCodexSessionConfiguration(requestedContext.configuration);
    requestedContext.signal?.throwIfAborted();
    const readiness = await waitForCodexCaller(Promise.resolve(checkReadiness()), requestedContext.signal);
    if (readiness.status !== "ready") {
      throw new Error(
        readiness.reason?.code ?? `codex_readiness_${readiness.status}`,
      );
    }
    if (requestedContext.sessionId === requestedContext.source.sessionId) {
      throw new Error(
        "Codex branch target must differ from its source session.",
      );
    }
    const context = await waitForCodexCaller(options.resolveContext(requestedContext), requestedContext.signal);
    const observations = createCodexSessionObservations(options.effectiveSettings, options.display);
    return createCodexProviderSession({
      context,
      effectiveSettings: options.effectiveSettings,
      observations,
      providerConversationId: null,
      onProviderConversationCreated: (providerConversationId) =>
        callCodexApplication(() => context.onBindingCreated(
          createProviderSessionBinding({
            conversationId: providerConversationId,
          }),
        )),
      materialize: async ({
        providerConversationId,
        onProviderConversationCreated,
        signal,
      }, configuration) => {
        const branchContext = { ...context, configuration, signal };
        if (providerConversationId) {
          return materializeCodexSession(branchContext, providerConversationId, observations);
        }
        if (!onProviderConversationCreated) {
          throw new Error(
            "Codex branch target requires an identity observer.",
          );
        }
        const { client, skillLoading, source } = await createSessionClient(branchContext);
        client.admitThrough(observations.owner);
        // After the handshake, each step of the fork has Codex's ordinary request timeout.
        const work = <T>(step: (stepSignal: AbortSignal) => Promise<T>) => client.withinRequestTimeout(options.requestTimeoutMs, signal, step);
        const waiters = createCodexCallWaiters('opening');
        const leave = waiters.join(signal);
        let admitted = false;
        try {
          await client.initialize(signal);
          if (!source.isCurrent()) throw new Error('codex_environment_source_changed');
          if (skillLoading.kind !== 'empty') await work((stepSignal) => skillLoading.initialize(client, stepSignal));
          const sourceThreadId =
            context.source.binding.conversationId;
          const sourceBefore = parseCodexThreadHistory(
            await work((stepSignal) => client.readThread({
              threadId: sourceThreadId,
              includeTurns: true,
              signal: stepSignal,
            })),
          );
          if (sourceBefore.threadId !== sourceThreadId) {
            throw new Error(
              "Codex thread/read returned a different source thread.",
            );
          }
          const opening = await observations.settings.opening(signal);
          if (!source.isCurrent()) throw new Error('codex_environment_source_changed');
          const forkResult = await work((stepSignal) => waitForCodexCaller(client.forkThread({
            threadId: sourceThreadId,
            lastTurnId: context.source.throughTurn.historyAnchor,
            cwd: branchContext.workingDirectory,
            ...opening.params,
          }, stepSignal, () => {
            admitted = true;
            opening.sending();
          }, waiters), stepSignal));
          const forkIdentity = parseCodexForkedThreadIdentity(forkResult);
          const childThreadId = forkIdentity.threadId;
          observations.settings.observeOpening('forked', forkResult);
          observations.settings.collaboration.observeOpening(childThreadId, forkResult);
          // The fork's answer settles its opening; a verification read that fails after it leaves the child as forked.
          observations.settings.settleOpening('accepted');
          onProviderConversationCreated(childThreadId);
          const [sourceAfter, child] = await Promise.all([sourceThreadId, childThreadId].map((threadId) =>
            work((stepSignal) => client.readThread({ threadId, includeTurns: true, signal: stepSignal })).then(parseCodexThreadHistory)));
          verifyCodexThreadBranch({
            sourceBefore,
            sourceAfter,
            child,
            historyAnchor: context.source.throughTurn.historyAnchor,
            forkResult: forkIdentity,
          });
          return createCodexSessionMaterialization({
            client,
            instanceId: options.instanceId,
            context: { ...context, configuration },
            threadId: childThreadId,
            usageOrigin: 'continued',
            observations,
            environment: createSessionEnvironment({ client, context: branchContext, threadId: childThreadId, skillLoading, source }),
          }, {
            instanceId: options.instanceId,
            structuredOutput: options.structuredOutput,
            now: options.now,
            requestTimeoutMs: options.requestTimeoutMs,
          });
        } catch (error) {
          observations.settings.settleOpening(error instanceof CodexAppServerRequestError ? 'refused' : admitted ? 'lost' : 'unsent');
          // The branch is Codex's own fork, verified through its thread history; neither is emulated.
          const unoffered = ['thread/fork', 'thread/read'].find((method) => codexMethodUnoffered(error, method));
          return failOpening(unoffered ? new CodexUnsupportedError('codex_session_branch_unsupported',
            `The running Codex does not offer ${unoffered}.`, { cause: error }) : error, () => closeTrackedClient(client));
        } finally {
          leave();
        }
      },
      closeClient: closeTrackedClient,
      stopProcess,
      joinSessionStops,
      joinClose,
      ...(options.managedContent === undefined ? {} : { managedContent: options.managedContent }),
      ...(options.onFailure === undefined ? {} : { onFailure: options.onFailure }),
      requestTimeoutMs: options.requestTimeoutMs,
      now: options.now,
    });
  };

  return branchSession;
}
