// ------------------------------------------------------------------------------------------------
//                turns.ts - Codex session materialization with its turn coordinator and disposal - Dependencies: turn, usage
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerClient } from '../client.js';
import type { CodexNativeSessionResources, CodexSessionMaterialization, CodexTurnCoordinator, CodexTurnDependencies } from '../turn/contracts.js';
import { createCodexTurnControl } from '../turn/control.js';
import { createCodexTurnExecution } from '../turn/execution.js';
import { createCodexTurnRequests } from '../turn/requests.js';
import { createCodexTokenUsage } from '../usage.js';
import { restoreCodexSessionSettings } from './settingsRestore.js';

export function createCodexSessionMaterialization(
  input: CodexNativeSessionResources,
  dependencies: CodexTurnDependencies,
): CodexSessionMaterialization {
  input.observations.threads.root(input.threadId);
  const requests = createCodexTurnRequests(input.client, input.observations);
  const usage = createCodexTokenUsage(dependencies.structuredOutput, input.usageOrigin, input.threadId,
    input.observations.threads, input.observations.contextUsage);
  const control = createCodexTurnControl({ materialization: input, requests, now: dependencies.now, requestTimeoutMs: dependencies.requestTimeoutMs });
  const execution = createCodexTurnExecution({
    ...dependencies, materialization: input, control: control.state, abandonTurn: control.abandonTurn, requests, usage,
  });
  return Object.freeze({
    ...input,
    usage,
    turns: Object.freeze<CodexTurnCoordinator>({
      previousTurnEnd: control.state.previousTurnEnd,
      runTurn: execution.runTurn,
      resolveRequest: execution.resolveRequest,
      interruptTurn: control.interruptTurn,
      steerTurn: control.steerTurn,
      retire() {
        // The output reader owns the publication state until it flushes the closed connection.
        control.retire();
      },
      endRunningTurn: (signal) => control.endForClose(signal).catch(() => false),
      restoreSettings: (signal) => restoreCodexSessionSettings(input, signal),
    }),
  });
}

export async function disposeCodexSessionMaterialization(
  state: CodexSessionMaterialization,
  closeClient: (client: CodexAppServerClient) => Promise<void>,
): Promise<void> {
  state.environment.dispose();
  state.turns.retire();
  await closeClient(state.client);
}
