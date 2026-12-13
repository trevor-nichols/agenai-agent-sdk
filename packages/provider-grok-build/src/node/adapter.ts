// ------------------------------------------------------------------------------------------------
//                adapter.ts - Session-scoped Grok Build ACP adapter
// ------------------------------------------------------------------------------------------------

import type {
  AgentProviderAdapter,
  AgentProviderAuthentication,
  AgentProviderBranchSessionInput,
  AgentProviderSessionContext,
} from '@agen-ai/agent-runtime';

import { createProviderSessionBinding } from '@agen-ai/provider-kit';
import type { ProviderIdentity } from '@agen-ai/provider-kit';
import type { GrokBuildProviderOptions } from '../options.js';
import { createGrokBuildOpeningTrust } from './openingFolderTrust.js';
import { withGrokBuildDisplayPolicy } from './displayText.js';
import { GROK_BUILD_CANCEL_GRACE_MS } from './constants.js';
import { openGrokBuildProviderSession } from './providerSession.js';
import type {
  CreateGrokBuildSessionMaterializationRuntimeInput,
  GrokBuildSessionMaterializationRuntimeFactory,
} from './materializationRuntime.js';
import type { GrokBuildEffectiveSettings } from './effectiveSettings.js';
import type { GrokBuildSessionMaterializer } from './sessionMaterializer.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export class GrokBuildManagedAdapterError extends Error {
  constructor(readonly reasonCode: string) {
    super('The managed Grok Build adapter rejected the operation.');
    this.name = 'GrokBuildManagedAdapterError';
  }
}

export interface CreateGrokBuildManagedAdapterInput {
  readonly identity: ProviderIdentity;
  readonly materialize: GrokBuildSessionMaterializer;
  readonly authentication: AgentProviderAuthentication;
  readonly displayPolicy?: GrokBuildProviderOptions['displayPolicy'];
  readonly managedContent?: GrokBuildProviderOptions['managedContent'];
  readonly createRuntime?: GrokBuildSessionMaterializationRuntimeFactory;
  readonly onLifecycleFailure?: CreateGrokBuildSessionMaterializationRuntimeInput['onLifecycleFailure'];
  readonly effectiveSettings?: () => GrokBuildEffectiveSettings | undefined;
  readonly now?: () => Date;
  readonly cancelGraceMs?: number;
}

// ------------------------------------------------------------------------------------------------
//                Adapter Factory
// ------------------------------------------------------------------------------------------------

export function createGrokBuildManagedAdapter(
  input: CreateGrokBuildManagedAdapterInput,
): AgentProviderAdapter {
  const now = input.now ?? (() => new Date());
  const cancelGraceMs = input.cancelGraceMs ?? GROK_BUILD_CANCEL_GRACE_MS;
  if (
    !Number.isSafeInteger(cancelGraceMs) ||
    cancelGraceMs <= 0
  ) {
    throw new GrokBuildManagedAdapterError('grok_build_cancel_grace_invalid');
  }

  const openSession = async (
    context: AgentProviderSessionContext,
    providerConversationId: string | null,
    onProviderConversationCreated?: (providerConversationId: string) => void,
    branchSource?: AgentProviderBranchSessionInput['source'],
  ) => {
    const openingTrust = createGrokBuildOpeningTrust(context);
    return withGrokBuildDisplayPolicy(input.displayPolicy, () => openGrokBuildProviderSession({
      context,
      displayPolicy: input.displayPolicy,
      managedContent: input.managedContent,
      instanceId: input.identity.instanceId,
      providerConversationId,
      onProviderConversationCreated,
      materialize: (request) => input.materialize({
        ...request, ...(request.providerThreadId === null && branchSource ? { branchSource } : {}),
        ...(openingTrust ? { openingTrust: (native) => withGrokBuildDisplayPolicy(input.displayPolicy, () => openingTrust(native)) } : {}),
      }),
      createRuntime: input.createRuntime,
      onLifecycleFailure: input.onLifecycleFailure,
      ...(input.effectiveSettings ? { effectiveSettings: input.effectiveSettings } : {}),
      now,
      cancelGraceMs,
    }));
  };

  const adapter: AgentProviderAdapter = {
    createSession: (context) =>
      openSession(context, null, (providerConversationId) =>
        context.onBindingCreated(
          createProviderSessionBinding({
            conversationId: providerConversationId,
          }),
        ),
      ),
    resumption: {
      kind: 'supported',
      resumeSession: (context) =>
        openSession(context, context.binding.conversationId),
    },
    branching: {
      kind: 'through_turn',
      branchSession: (context) => openSession(context, null, (conversationId) =>
        context.onBindingCreated(createProviderSessionBinding({ conversationId })), context.source),
    },
    authentication: input.authentication,
    sessionInteractions: {
      kind: 'supported',
      producerOwnership: 'exclusive',
      humanWait: ['bounded', 'until_withdrawn_or_closed'],
      mappings: [
        { openingOperation: 'create', requestKind: 'decision' },
        { openingOperation: 'resume', requestKind: 'decision' },
        { openingOperation: 'branch', requestKind: 'decision' },
      ],
    },
  };
  return Object.freeze(adapter);
}
