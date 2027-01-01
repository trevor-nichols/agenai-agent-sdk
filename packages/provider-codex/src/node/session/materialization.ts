// ------------------------------------------------------------------------------------------------
//                materialization.ts - Opens a session's Codex process and its native thread
// ------------------------------------------------------------------------------------------------

import type { AgentProviderSessionContext } from '@agen-ai/agent-runtime';

import { CodexAppServerRequestError } from '../client.js';
import { createCodexCallWaiters, waitForCodexCaller } from '../client/joinedCall.js';
import { codexMethodUnoffered, CodexUnsupportedError } from '../client/unoffered.js';
import { needsThreadFeatures, verifyThreadFeatures } from '../controls/featureReadback.js';
import { verifyControlOpening } from '../controls/opening.js';
import { controlOpeningSettings } from '../controls/wire.js';
import type { CodexAuthMode } from '../homeLayout.js';
import type { CodexSessionObservations } from '../mapperTypes.js';
import { codexRecord, codexString, type CodexJsonValue } from '../protocol.js';
import { createCodexSessionMaterialization } from '../providerSession.js';
import type { CodexSessionMaterialization, CodexTurnDependencies } from '../turn/contracts.js';
import type { CodexClientResources } from './clients.js';
import { failOpening } from './openingCleanup.js';
import { assertVerifiedCodexThread } from './verifiedThread.js';

function threadIdFromResult(result: unknown): string | null {
  return codexString(codexRecord(codexRecord(result).thread).id) ?? null;
}

export function createCodexSessionMaterializer(options: CodexTurnDependencies & {
  readonly authMode: CodexAuthMode;
  /** Codex's `serviceName` for threads the provider starts: the application's client name. */
  readonly serviceName: string;
  readonly clients: Pick<CodexClientResources,
    'assertActive' | 'createSessionClient' | 'createSessionEnvironment' | 'closeClient'
  >;
}) {
  const authMode = options.authMode;
  const {
    assertActive: assertNotDisposed,
    createSessionClient,
    createSessionEnvironment,
    closeClient: closeTrackedClient,
  } = options.clients;

  async function materializeCodexSession(
    input: AgentProviderSessionContext,
    providerConversationId: string | null,
    observations: CodexSessionObservations,
    onProviderThreadCreated?: (providerThreadId: string) => void,
  ): Promise<CodexSessionMaterialization> {
    assertNotDisposed(input.sessionId);
    if (providerConversationId === null && !onProviderThreadCreated) {
      throw new Error(
        "Codex provider conversation creation requires an identity observer.",
      );
    }

    const { owner, verification } = observations;
    const controls = verification?.controls;
    verification?.assertCurrent();
    const { client, skillLoading, source } = await createSessionClient(input);
    client.admitThrough(owner);
    // After the handshake, each step of the opening has Codex's ordinary request timeout.
    const work = <T>(step: (signal: AbortSignal) => Promise<T>) => client.withinRequestTimeout(options.requestTimeoutMs, input.signal, step);
    const waiters = createCodexCallWaiters('opening');
    const leave = waiters.join(input.signal);
    let threadResult: CodexJsonValue;
    let admitted = false;
    try {
      await client.initialize(input.signal);
      if (verification) await work((signal) => verification.verify(client, signal));
      if (!source.isCurrent()) throw new Error('codex_environment_source_changed');
      // A process the close took over only binds the thread to return its settings: what else a process sets up is skipped.
      if (skillLoading.kind !== 'empty' && owner.state() === 'open') await work((signal) => skillLoading.initialize(client, signal));
      // `initialize` waited for the process's own read, which is what Codex binds as it creates a thread.
      await observations.settings.prepare(async () => (await client.ownConfigurationValue()) ?? null, input.signal);
      const opening = await observations.settings.opening(input.signal);
      if (!source.isCurrent()) throw new Error('codex_environment_source_changed');
      // The last synchronous boundary before the frame: a close that began by now leaves the resume no setting to carry.
      const permissions = owner.state() === 'open' ? opening.params : {};
      if (owner.state() !== 'open') observations.settings.settleOpening('unsent');
      const sending = () => {
        admitted = true;
        if (owner.state() === 'open') opening.sending();
      };
      threadResult = providerConversationId
        ? await work((signal) => waitForCodexCaller(client.resumeThread({ threadId: providerConversationId, cwd: input.workingDirectory, ...permissions }, signal, sending, waiters), signal))
        : await work((signal) => waitForCodexCaller(client.startThread(
            {
              ...permissions,
              ...(controls ? controlOpeningSettings(controls) : { cwd: input.workingDirectory }),
              serviceName: options.serviceName,
              // Native copied history keeps forks independent of the source session's CODEX_HOME.
              ...(authMode === 'api_key' ? { historyMode: 'legacy' } : {}),
            },
            signal,
            sending,
            waiters,
          ), signal));
      if (verification) {
        assertVerifiedCodexThread(verification, threadResult, input.workingDirectory, providerConversationId === null
          ? { method: 'thread/start' } : { method: 'thread/resume', threadId: providerConversationId });
        if (controls) {
          // Codex may reload project settings at open. Recheck the executing process before exposing a binding.
          await work((signal) => verification.verify(client, signal));
          verifyControlOpening(controls, threadResult, verification.protects, observations.display);
          if (needsThreadFeatures(controls.selection)) {
            await work((signal) => verifyThreadFeatures(controls, client, signal, verification.assertCurrent, 'open'));
          }
        }
      }
    } catch (error) {
      observations.settings.settleOpening(error instanceof CodexAppServerRequestError ? 'refused' : admitted ? 'lost' : 'unsent');
      return failOpening(codexMethodUnoffered(error, 'thread/resume')
        ? new CodexUnsupportedError('codex_session_resume_unsupported', 'The running Codex does not offer thread/resume.', { cause: error })
        : error, () => closeTrackedClient(client));
    } finally {
      leave();
    }
    const threadId = threadIdFromResult(threadResult);
    if (!threadId) {
      observations.settings.settleOpening('lost');
      return failOpening(new Error("Codex app-server did not return a thread id."), () => closeTrackedClient(client));
    }
    if (providerConversationId && threadId !== providerConversationId) {
      observations.settings.settleOpening('lost');
      return failOpening(new Error("Codex app-server resumed a different thread id."), () => closeTrackedClient(client));
    }
    observations.settings.observeOpening(providerConversationId === null ? 'started' : 'resumed', threadResult);
    observations.settings.collaboration.observeOpening(threadId, threadResult);
    // Codex's answer settles the opening; whatever fails after it leaves the thread as that answer says.
    observations.settings.settleOpening('accepted');
    if (providerConversationId === null) {
      try {
        onProviderThreadCreated!(threadId);
      } catch (error) {
        return failOpening(error, () => closeTrackedClient(client));
      }
    }
    try { return createCodexSessionMaterialization({
      client,
      instanceId: options.instanceId,
      context: input,
      threadId,
      usageOrigin: providerConversationId === null ? 'started' : 'continued',
      observations,
      environment: createSessionEnvironment({ client, context: input, threadId, skillLoading, source }),
    }, {
      instanceId: options.instanceId,
      structuredOutput: options.structuredOutput,
      now: options.now,
      requestTimeoutMs: options.requestTimeoutMs,
    }); } catch (error) {
      return failOpening(error, () => closeTrackedClient(client));
    }
  }

  return materializeCodexSession;
}
