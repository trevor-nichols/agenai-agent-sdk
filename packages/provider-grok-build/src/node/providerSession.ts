// ------------------------------------------------------------------------------------------------
//                providerSession.ts - Grok Build provider session ports over the materialization runtime
// ------------------------------------------------------------------------------------------------

import type {
  AgentInstanceId,
  AgentManagedContentCatalog,
} from '@agen-ai/agent-protocol';
import {
  createAgentProviderSessionCleanupError,
  type AgentProviderSession,
  type AgentProviderSessionContext,
} from '@agen-ai/agent-runtime';

import { createProviderSessionIdentity, ProviderStartupCleanupError, type ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import { GROK_BUILD_PROVIDER_KEY } from '../identity.js';
import type { GrokBuildSessionMaterializer } from './sessionMaterializer.js';



import { createGrokBuildCollaborationGraph } from './collaboration.js';
import type { GrokBuildEffectiveSettings } from './effectiveSettings.js';
import { createGrokBuildSessionSettingsMemory, grokBuildSessionSettings } from './sessionSettings.js';
import { createGrokBuildProviderSession, type GrokBuildSessionConfiguration } from './sessionPorts.js';
import { createProviderSessionBinding } from '@agen-ai/provider-kit';

import {
  createGrokBuildSessionMaterializationRuntime,
  GrokBuildSessionRuntimeError,
  type CreateGrokBuildSessionMaterializationRuntimeInput,
  type GrokBuildSessionMaterializationRuntimeFactory,
} from './materializationRuntime.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface OpenGrokBuildProviderSessionInput {
  readonly displayPolicy?: ProviderDisplayPolicy;
  readonly managedContent?: AgentManagedContentCatalog;
  readonly context: AgentProviderSessionContext;
  readonly instanceId: AgentInstanceId;
  readonly providerConversationId: string | null;
  readonly onProviderConversationCreated?: (
    providerConversationId: string,
  ) => void;
  readonly materialize: GrokBuildSessionMaterializer;
  readonly createRuntime?: GrokBuildSessionMaterializationRuntimeFactory;
  readonly onLifecycleFailure?: CreateGrokBuildSessionMaterializationRuntimeInput['onLifecycleFailure'];
  readonly effectiveSettings?: () => GrokBuildEffectiveSettings | undefined;
  readonly now: () => Date;
  readonly cancelGraceMs: number;
}


// ------------------------------------------------------------------------------------------------
//                Returned Provider Session
// ------------------------------------------------------------------------------------------------

// ------------------------------------------------------------------------------------------------
//                Open Transaction
// ------------------------------------------------------------------------------------------------

export async function openGrokBuildProviderSession(
  input: OpenGrokBuildProviderSessionInput,
): Promise<AgentProviderSession> {
  const createRuntime =
    input.createRuntime ?? createGrokBuildSessionMaterializationRuntime;
  const configuration: GrokBuildSessionConfiguration = { current: input.context.configuration };
  grokBuildSessionSettings(configuration.current);
  const settingsMemory = createGrokBuildSessionSettingsMemory();
  const observations = Object.freeze({
    collaboration: createGrokBuildCollaborationGraph(),
    settings: () => input.effectiveSettings?.(),
  });
  const runtime = createRuntime({
    workingDirectory: input.context.workingDirectory,
    context: createProviderSessionIdentity({
      instanceId: input.instanceId,
      sessionId: input.context.sessionId,
    }),
    materialize: input.materialize,
    settings: () => grokBuildSessionSettings(configuration.current),
    settingsMemory,
    observations,
    onLifecycleFailure: input.onLifecycleFailure,
  });
  try {
    const access = await runtime.ensureStarted(
      input.context,
      input.providerConversationId,
      input.onProviderConversationCreated,
    );
    if (
      input.providerConversationId &&
      access.providerThreadId !== input.providerConversationId
    ) {
      throw new GrokBuildSessionRuntimeError(
        'grok_build_session_binding_mismatch',
      );
    }
    const binding = createProviderSessionBinding({
      conversationId: access.providerThreadId,
    });
    return createGrokBuildProviderSession({
      context: input.context,
      displayPolicy: input.displayPolicy,
      managedContent: input.managedContent,
      binding,
      runtime,
      configuration,
      effortOmissions: settingsMemory.effortOmissions,
      observations,
      ...(input.effectiveSettings ? { effectiveSettings: input.effectiveSettings } : {}),
      now: input.now,
      cancelGraceMs: input.cancelGraceMs,
    });
  } catch (error) {
    try {
      await runtime.dispose();
    } catch (cleanupError) {
      throw createAgentProviderSessionCleanupError({
        providerKey: GROK_BUILD_PROVIDER_KEY, openingInput: input.context, errors: [error, cleanupError],
        async retryCleanup() {
          await runtime.dispose();
          if (error instanceof ProviderStartupCleanupError) await error.retryCleanup();
        },
      });
    }
    if (error instanceof ProviderStartupCleanupError) {
      throw createAgentProviderSessionCleanupError({
        providerKey: GROK_BUILD_PROVIDER_KEY, openingInput: input.context,
        errors: error.errors, retryCleanup: error.retryCleanup,
      });
    }
    throw error;
  }
}
