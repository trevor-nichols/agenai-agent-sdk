// ------------------------------------------------------------------------------------------------
//                matrixLogin.ts - The matrix fake's login port, one call under a scripted outcome
// ------------------------------------------------------------------------------------------------

import { createAgentAuthenticationOutput, type AgentProviderAuthentication } from "@agen-ai/agent-runtime";

import type { MatrixCore } from "./matrixProvider.js";

type Supported = Extract<AgentProviderAuthentication, { kind: "supported" }>;

const aborted = (signal: AbortSignal | undefined) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  signal?.addEventListener("abort", () => resolve(), { once: true });
});

/**
 * An accepted or thrown input stays live until a later definitive cancel; an accepted cancel leaves its login live; an
 * accepted sign-out, or confirmation, leaves the harness signing out until a later completed one. A pending login ends
 * once canceled or aborted, a pending input once canceled, and a pending cancel once its attempt is aborted.
 */
export function matrixAuthentication(core: MatrixCore, port: Supported): Supported {
  const { begin, end, live, operate, failure, cell, target, throws, raise } = core;
  const signals = new Map<string, AbortSignal | undefined>();
  const cancelStarted = Promise.withResolvers<void>();
  let cancelAt = 0;
  let clock = 0;
  let firstSignOut = target === "sign_out_confirm";
  return { ...port,
    async *start(input) {
      begin("login");
      signals.set(input.attemptId, input.signal);
      try {
        if (core.aimed("login")) {
          const occurredAt = new Date().toISOString();
          if (throws) throw raise();
          if (cell === "pending") return void await Promise.race([cancelStarted.promise, aborted(input.signal)]);
          yield createAgentAuthenticationOutput(cell === "refused" ? { attemptId: input.attemptId, status: "failed", occurredAt, error: failure("matrix_refused") }
            : { attemptId: input.attemptId, status: "completed", occurredAt });
          return;
        }
        yield* port.start(input);
      } finally {
        end("login");
      }
    },
    respond: (input) => {
      const at = (clock += 1);
      return operate("respond", () => cancelStarted.promise, {
        settled: () => port.respond!(input), refused: { status: "failed", error: failure("matrix_refused") }, accepted: { status: "accepted" },
        effect: `input@${at}`, afterRelease: () => ({ status: "failed", error: failure("matrix_released") }),
      });
    },
    async cancel(input) {
      const at = (clock += 1);
      cancelStarted.resolve();
      const receipt = await operate("cancel", () => aborted(signals.get(input.attemptId)), {
        settled: () => port.cancel(input), refused: { status: "failed", error: failure("matrix_refused") }, accepted: { status: "accepted" },
        effect: "login@cancel", afterRelease: () => port.cancel(input),
      });
      if (receipt.status === "canceled" || receipt.status === "completed") {
        cancelAt = at;
        for (const name of [...live.keys()]) if (name === "login@cancel" || (name.startsWith("input@") && Number(name.slice(6)) < cancelAt)) live.delete(name);
      }
      return receipt;
    },
    async signOut(input) {
      if (firstSignOut) {
        firstSignOut = false;
        begin("sign-out");
        return { status: "accepted" };
      }
      return operate(target === "sign_out_confirm" ? "sign_out_confirm" : "sign_out", () => aborted(input?.signal), {
        settled: async () => {
          const receipt = await port.signOut!(input);
          live.delete("sign-out");
          return receipt;
        },
        refused: { status: "failed", error: failure("matrix_refused") }, accepted: { status: "accepted" }, effect: "sign-out",
      });
    },
  };
}
