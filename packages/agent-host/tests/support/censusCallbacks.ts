// ------------------------------------------------------------------------------------------------
//                censusCallbacks.ts - The application's turn callbacks in one seeded interleaving
// ------------------------------------------------------------------------------------------------

import type { AgentRequest, AgentRequestResolution } from "@agen-ai/agent-protocol";
import type { AgentProviderOutput } from "@agen-ai/agent-runtime";

/**
 * One turn's handlers: a request answer (cancel, allow, throw or never), an output callback that may throw, and an
 * `onEvent` that may hold the turn's start until the seed's last phase or await a cleanup retry for its own session.
 */
export function applicationHandlers(next: () => number, held: Promise<void>, retryInCallback: () => Promise<void> | undefined) {
  const answer = (["cancel", "allow", "throw", "hang"] as const)[Math.floor(next() * 4)]!;
  const throwOnOutput = next() < 0.15;
  const holdStart = next() < 0.12;
  const retryAtStart = next() < 0.3;
  return {
    onEvent: (event: { type: string }) => {
      if (event.type !== "turn.started") return undefined;
      const retried = retryAtStart ? retryInCallback() : undefined;
      return retried ?? (holdStart ? held : undefined);
    },
    onRequest: async (request: AgentRequest): Promise<AgentRequestResolution | null> => {
      if (answer === "throw") throw new Error("The application's request handler failed.");
      if (answer === "hang") return new Promise<never>(() => {});
      if (answer === "cancel" || request.requestKind !== "approval") return null;
      return { requestKind: "approval", requestId: request.requestId, disposition: "selected", optionId: request.options[0]!.optionId };
    },
    onOutput: (output: AgentProviderOutput) => {
      if (throwOnOutput && output.kind === "event" && output.event.type === "request.opened") throw new Error("The application's output callback failed.");
    },
  };
}
