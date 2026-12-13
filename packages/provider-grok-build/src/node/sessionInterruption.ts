// ------------------------------------------------------------------------------------------------
//                sessionInterruption.ts - Grok's own cancel for interrupted and closing turns
// ------------------------------------------------------------------------------------------------

import type { AgentSessionBinding } from '@agen-ai/agent-protocol';
import type {
  AgentProviderSession,
  AgentProviderSessionContext,
  AgentProviderTurnInterruptionResult,
} from '@agen-ai/agent-runtime';

import type { GrokBuildSessionMaterializationRuntime } from './sessionContracts.js';
import { GrokBuildSessionRuntimeError } from './materializationRuntime.js';
import {
  assertGrokBuildRetainedTurnContext,
  type GrokBuildRetainedTurnContext,
} from './turnContext.js';
import type { GrokBuildProviderTurnState } from './turnInitialization.js';
import { teardownGrokBuildTurn } from './turnTeardown.js';

type InterruptTurnCommand = Parameters<
  Extract<AgentProviderSession['interruption'], { readonly kind: 'supported' }>['interruptTurn']
>[0];

export interface GrokBuildStartingTurn {
  readonly turnId: string;
  readonly controller: AbortController;
  readonly prepared: Promise<void>;
  started: boolean;
}

interface GrokBuildSessionInterruptionInput {
  readonly context: AgentProviderSessionContext;
  readonly binding: AgentSessionBinding;
  readonly runtime: GrokBuildSessionMaterializationRuntime;
  readonly turnState: GrokBuildProviderTurnState;
  readonly startingTurn: () => GrokBuildStartingTurn | undefined;
  readonly cancelGraceMs: number;
}

export function createGrokBuildSessionInterruption(input: GrokBuildSessionInterruptionInput) {
  const { turnState } = input;
  const teardown = (retained: GrokBuildRetainedTurnContext, reason: unknown) => teardownGrokBuildTurn({
    retained, reason, runtime: input.runtime, cancelGraceMs: input.cancelGraceMs,
    prepared: input.startingTurn()?.prepared,
  });

  return Object.freeze({
    interruptTurn(command: InterruptTurnCommand): Promise<AgentProviderTurnInterruptionResult> {
      const retained = turnState.retainedTurn;
      if (!retained) {
        const starting = input.startingTurn();
        if (starting?.turnId !== command.turnId) return Promise.resolve({ status: 'completed' });
        starting.controller.abort(command.reason);
        return starting.started ? starting.prepared.then(() => ({ status: 'canceled' })) : Promise.resolve({ status: 'canceled' });
      }
      assertGrokBuildRetainedTurnContext({ retained, ...input.context, turnId: command.turnId });
      if (retained.mappingContext.providerThreadId !== input.binding.conversationId) {
        throw new GrokBuildSessionRuntimeError('grok_build_session_binding_mismatch');
      }
      if (retained.cancellationAttempt) return retained.cancellationAttempt;
      if (retained.status === 'terminal') return Promise.resolve({ status: 'completed' });
      retained.status = 'canceling';
      return teardown(retained, command.reason);
    },
    closeRetainedTurn: teardown,
  });
}
