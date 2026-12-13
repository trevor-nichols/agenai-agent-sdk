// ------------------------------------------------------------------------------------------------
//                ports.ts - Codex session steering, environment, collaboration and generated resource ports - Dependencies: turn contracts
// ------------------------------------------------------------------------------------------------

import { callCodexApplication } from '../applicationCallbacks.js';
import type { AgentEnvironmentInvalidation, AgentSessionBinding, AgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { SessionMaterializationLifecycle } from '@agen-ai/provider-kit';
import { waitForCodexCaller } from '../client/joinedCall.js';
import type { CodexSessionMaterialization, CreateCodexProviderSessionInput } from '../turn/contracts.js';

const steeringRefused = (code: string, message: string) => Promise.resolve({
  status: 'rejected' as const, error: { code, message, category: 'unknown' as const, recovery: { kind: 'unknown' as const } },
});

/** Steering for the session's active turn, on the process that runs it. */
export function createCodexSessionSteering(
  lifecycle: SessionMaterializationLifecycle<CodexSessionMaterialization>,
  assertOpen: () => void,
  activeTurnId: () => AgentTurnId | null,
  context: CreateCodexProviderSessionInput['context'],
  binding: AgentSessionBinding,
): AgentProviderSession['steering'] {
  return {
    kind: 'supported',
    steerTurn(steerInput) {
      assertOpen();
      steerInput.signal?.throwIfAborted();
      if (activeTurnId() !== steerInput.turnId) {
        return steeringRefused('codex_turn_steer_turn_mismatch', 'Codex steering requires the exact active AgenAI turn.');
      }
      const state = lifecycle.current();
      if (!state) return steeringRefused('codex_turn_steer_session_unavailable', 'Codex steering requires a materialized provider session.');
      return state.turns.steerTurn({ ...context, ...steerInput, providerConversationId: binding.conversationId });
    },
  };
}

export function createCodexSessionEnvironmentPort(
  lifecycle: SessionMaterializationLifecycle<CodexSessionMaterialization>,
  assertOpen: () => void,
): AgentProviderSession['environment'] {
  return {
    kind: 'read_and_watch',
    domains: ['content', 'extensions', 'integrations'],
    async readEnvironment(read) {
      assertOpen();
      const state = lifecycle.current();
      if (!state || !lifecycle.isCurrent(state)) throw new Error('codex_environment_session_unavailable');
      const port = state.environment.port;
      if (port.kind === 'unsupported') throw new Error('codex_environment_session_unavailable');
      read.signal.throwIfAborted();
      const snapshot = await waitForCodexCaller(port.readEnvironment(read), read.signal);
      if (!lifecycle.isCurrent(state)) throw new Error('codex_environment_session_unavailable');
      return snapshot;
    },
    watchEnvironment(watch) {
      const returned = new AbortController();
      const signal = AbortSignal.any([watch.signal, returned.signal]);
      const done = (): IteratorReturnResult<undefined> => ({ done: true, value: undefined });
      let source: AsyncIterator<AgentEnvironmentInvalidation> | undefined;
      let isCurrent: (() => boolean) | undefined;
      const close = async () => {
        returned.abort();
        const ending = source?.return?.();
        if (ending) await waitForCodexCaller(ending, signal, done);
        return done();
      };
      const iterator: AsyncIterator<AgentEnvironmentInvalidation> = {
        async next() {
          if (returned.signal.aborted) return done();
          signal.throwIfAborted();
          if (!source) {
            assertOpen();
            const state = lifecycle.current();
            if (!state || !lifecycle.isCurrent(state)) throw new Error('codex_environment_session_unavailable');
            const port = state.environment.port;
            if (port.kind !== 'read_and_watch') throw new Error('codex_environment_session_unavailable');
            source = port.watchEnvironment({ ...watch, signal })[Symbol.asyncIterator]();
            isCurrent = () => lifecycle.isCurrent(state);
          }
          const step = await waitForCodexCaller(source.next(), signal, done);
          if (step.done) returned.abort();
          else if (!isCurrent?.()) throw new Error('codex_environment_session_unavailable');
          return step;
        },
        return: close,
        async throw(error) {
          await close();
          throw error;
        },
      };
      return { [Symbol.asyncIterator]: () => iterator };
    },
  };
}

export function createCodexSessionCollaborationControl(
  input: CreateCodexProviderSessionInput,
  assertOpen: () => void,
): AgentProviderSession['collaboration'] {
  return {
    kind: 'supported',
    spawnCollaboration() {
      throw new Error('codex_collaboration_spawn_unsupported');
    },
    controlCollaboration({ control, onProviderExecutionStarted, signal }) {
      assertOpen();
      signal?.throwIfAborted();
      const node = input.observations.collaboration.inspect(control.collaborationId);
      if (!node || control.action !== 'inspect') throw new Error('codex_collaboration_control_unsupported');
      callCodexApplication(() => onProviderExecutionStarted?.());
      return node;
    },
  };
}

export function createCodexSessionGeneratedResourceAccess(
  input: CreateCodexProviderSessionInput,
  assertOpen: () => void,
): AgentProviderSession['generatedResources'] {
  return {
    kind: 'supported',
    getGeneratedResource({ resourceId, signal }) {
      assertOpen();
      signal?.throwIfAborted();
      return input.observations.generatedImages.inspect(resourceId);
    },
  };
}
