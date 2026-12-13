// ------------------------------------------------------------------------------------------------
//                sessions.ts - Generated provider sessions driven through the validated close, checked against item 7 - Dependencies: model, clock, harness
// ------------------------------------------------------------------------------------------------

import type { MockTimers } from "node:test";

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import {
  AgentProviderContractError,
  AgentProviderSessionCleanupError,
  agentCleanupOwed,
  createAgentEventOutput,
  type AgentProviderSession,
} from "../../../src/index.js";

import { createHarness, deferred, makeBinding } from "../hostBindings/harness.js";
import { scenario as interactionScenario } from "../sessionInteractions.js";
import { flush, settle, watch, type Settled } from "./clock.js";
import {
  CLEANUP_DEADLINE_MS as AGENT_CLEANUP_DEADLINE_MS, OWED_ENTRY_LIMIT, CleanupPortModel,
  type Behaviour, type Detachment, type Expectation, type Reentry, type ReleaseMode,
} from "./model.js";

export interface SessionScenario {
  readonly wrapper: "plain" | "interaction";
  readonly behaviours: readonly Behaviour[];
  readonly reenter: Reentry;
  readonly release: ReleaseMode;
  readonly detached: Detachment;
}

/** The close an abort listener makes, by how its input differs from the first caller's. */
function reenteredInput(reentry: Exclude<Reentry, "none">): { input: { reason: "shutdown" | "idle"; signal?: AbortSignal }; cancel: () => void } {
  const own = new AbortController();
  if (reentry === "same") return { input: { reason: "shutdown" }, cancel: () => {} };
  if (reentry === "reason") return { input: { reason: "idle" }, cancel: () => {} };
  return { input: { reason: "idle", signal: own.signal },
    cancel: reentry === "canceled" ? () => own.abort(new Error("the reentering caller canceled its own close")) : () => {} };
}

class ProviderFailure extends Error {}
class ReleaseFailure extends Error {}

const operationInput = (name: string) => ({
  invocation: { invocationId: parseAgentOperationInvocationId(name), operationId: parseAgentOperationId("fake.session.reset"),
    expectedRevision: 1, values: [] },
  observationTurnId: parseAgentTurnId(`${name}-observer`),
});

/** What a public close did, in the model's terms, or `internal:` and what surfaced that the application must not see. */
function classify(settled: Settled<unknown>): string {
  if (settled.kind === "pending") return "pending";
  if (settled.kind === "fulfilled") {
    const value = settled.value as { kind?: string; owed?: readonly string[] } | undefined;
    if (value === undefined) return "complete";
    if (value.kind === "cleanup_owed" && value.owed?.every((entry) => entry.startsWith("session close: "))) return "deadline";
    if (value.kind === "cleanup_owed" && value.owed?.every((entry) => entry.startsWith("provider close "))) return "owed";
    return `internal: ${JSON.stringify(value)}`;
  }
  const error = settled.error;
  const invalid = (cause: unknown) => cause instanceof AgentProviderContractError && cause.code === "invalid_cleanup_outcome";
  if (invalid(error)) return "contract_failure";
  if (error instanceof ProviderFailure) return "failed_by_provider";
  if (error instanceof ReleaseFailure) return "failed_by_release";
  if (error instanceof AgentProviderSessionCleanupError) {
    if (typeof error.retryCleanup !== "function") return "internal: a cleanup error without its retry";
    if (error.errors.some((cause) => cause instanceof ProviderFailure)) return "failed_by_provider";
    if (error.errors.some(invalid)) return "contract_failure";
    if (error.errors.some((cause) => cause instanceof ReleaseFailure)) return "failed_by_release";
    if (error.errors.some((cause) => cause instanceof Error && /before its deadline/u.test(cause.message))) return "deadline";
  }
  return `internal: ${String(error)}`;
}

const expected = (expectation: Expectation) => expectation.kind;

/** One scenario's violations of item 7; empty when the wrapper held every rule. */
export async function runSessionScenario(timers: MockTimers, scenario: SessionScenario): Promise<string[]> {
  const violations: string[] = [];
  const hang = deferred<void>();
  const heldRelease = deferred<void>();
  const observer = deferred<void>();
  const stopped = deferred<void>();
  let active = 0;
  let maxActive = 0;
  let providerCalls = 0;
  let releaseFailed = false;
  let lifetimeSignal: AbortSignal | undefined;
  let capturing = false;
  let inputsChecked = true;
  const callerSignals = new Set<AbortSignal>();
  const callerInput = () => {
    const signal = new AbortController().signal;
    callerSignals.add(signal);
    return { reason: "shutdown" as const, signal };
  };
  const transformSession = (session: AgentProviderSession, context: { sessionId: string }): AgentProviderSession => {
    if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
    const operations = session.operations;
    let call = 0;
    return { ...session,
      operations: { ...operations,
        listOperations(listInput = {}) {
          // Only the catalog read that captures the session's signal waits for its stop; every other read passes.
          if (!capturing) return operations.listOperations(listInput);
          capturing = false;
          lifetimeSignal = listInput.signal;
          return new Promise((resolve) => listInput.signal?.addEventListener("abort", () => resolve(operations.listOperations()), { once: true }));
        },
        async invokeOperation(input) {
          input.onProviderExecutionStarted?.();
          // A late operation's next output arrives once the session's close reached the provider.
          if (scenario.detached === "late" && String(input.invocation.invocationId) === "cleanup-detached") await stopped.promise;
          await input.onOutput?.(createAgentEventOutput({ protocolVersion: 14, sessionId: context.sessionId as never,
            turnId: input.observationTurnId, occurredAt: "2026-11-26T00:00:00.000Z", type: "runtime.warning",
            payload: { code: "cleanup_contract", message: "An observation the application holds." } }));
          return { invocationId: input.invocation.invocationId, status: "completed" as const };
        } },
      async close(input) {
        call += 1;
        providerCalls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        stopped.resolve();
        if (inputsChecked && (input.reason !== "shutdown" || !input.signal || input.signal.aborted || callerSignals.has(input.signal))) {
          violations.push(`provider close ${call} did not receive the first caller's reason and a live independent wait`);
        }
        try {
          const behaviour = scenario.behaviours[call - 1] ?? "complete";
          if (behaviour === "owed") return agentCleanupOwed([`provider close ${call}`]);
          if (behaviour === "overflow") return agentCleanupOwed(Array.from({ length: OWED_ENTRY_LIMIT + 1 }, (_, entry) => `provider close ${call} part ${entry}`));
          if (behaviour === "throw") throw new ProviderFailure(`provider close ${call} failed`);
          if (behaviour === "hang") await hang.promise;
          if (behaviour === "hang_reject") {
            await hang.promise;
            throw new ProviderFailure(`provider close ${call} failed once released`);
          }
          if (behaviour === "never") await new Promise<never>(() => {});
          await session.close(input);
          return undefined;
        } finally { active -= 1; }
      } };
  };
  const host = makeBinding({ async release() {
    if (scenario.release === "held") await heldRelease.promise;
    if (scenario.release === "fails_once" && !releaseFailed) {
      releaseFailed = true;
      throw new ReleaseFailure("host binding release failed");
    }
  } });
  const fixture = scenario.wrapper === "plain"
    ? await createHarness({ transformSession })
    : await interactionScenario({ openingOffer: false, transformSession });
  const session = await (scenario.wrapper === "plain" ? fixture.open("create", host.binding)
    : fixture.open("create", host.binding, { interactions: { onRequest() {} } }));
  if (session.operations.kind !== "supported") throw new Error("The validated session must offer operations.");
  let reentered: (() => Settled<unknown>) | undefined;
  let reenteredSignal: AbortSignal | undefined;
  if (scenario.reenter !== "none") {
    // An operation's catalog read carries the session's own signal; its abort listener calls close again.
    const reentry = reenteredInput(scenario.reenter);
    reenteredSignal = reentry.input.signal;
    if (reenteredSignal) callerSignals.add(reenteredSignal);
    capturing = true;
    void Promise.resolve(session.operations.invokeOperation(operationInput("cleanup-capture"))).catch(() => undefined);
    await flush();
    if (!lifetimeSignal) violations.push("the session's signal never reached the provider");
    lifetimeSignal?.addEventListener("abort", () => {
      try { reentered = watch(Promise.resolve(session.close(reentry.input))); }
      catch (error) { reentered = watch(Promise.reject(error)); }
      reentry.cancel();
    }, { once: true });
  }
  let operation: (() => Settled<unknown>) | undefined;
  if (scenario.detached !== "none") {
    operation = watch(Promise.resolve(session.operations.invokeOperation({ ...operationInput("cleanup-detached"),
      onOutput: scenario.detached === "held" ? () => observer.promise : () => {} })));
    await flush();
  }
  const model = new CleanupPortModel(scenario.behaviours, scenario.release);
  for (let index = 0; index < 3; index += 1) {
    const expectation = model.call();
    const callsBefore = providerCalls;
    const { settled, elapsed } = await settle(timers, () => Promise.resolve(session.close(callerInput())), AGENT_CLEANUP_DEADLINE_MS + 5_000);
    const reentrantCalls = providerCalls - callsBefore - (expectation.providerCall ? 1 : 0);
    if (elapsed > AGENT_CLEANUP_DEADLINE_MS) violations.push(`close ${index + 1} returned after its deadline (${elapsed} ms)`);
    if (classify(settled) !== expected(expectation)) violations.push(`close ${index + 1}: ${classify(settled)}, the model says ${expected(expectation)}`);
    if (reentrantCalls !== 0) violations.push(`close ${index + 1} made ${providerCalls - callsBefore} provider calls, the model ${expectation.providerCall ? 1 : 0}`);
    if (index === 0 && scenario.reenter !== "none" && !reentered) violations.push("the abort listener never called close again");
    if (index === 0 && reentered) {
      const outcome = reentered();
      if (scenario.reenter === "canceled") {
        if (outcome.kind !== "rejected" || outcome.error !== reenteredSignal?.reason) {
          violations.push("the caller that canceled its reentered close did not receive its abort reason");
        }
      } else if (classify(outcome) !== expected(expectation)) {
        violations.push(`the reentered close: ${classify(outcome)}, the model says ${expected(expectation)}`);
      }
    }
  }
  if (operation) {
    const outcome = operation();
    if (outcome.kind !== "rejected" || !(outcome.error instanceof DOMException) || outcome.error.name !== "AbortError") {
      violations.push(`the ${scenario.detached} operation the stop detached ended ${outcome.kind === "rejected" ? String(outcome.error) : outcome.kind}`);
    }
  }
  hang.resolve();
  heldRelease.resolve();
  observer.resolve();
  await flush();
  model.releaseHolds();
  // After release the model still decides every call: a provider call that never settles keeps its attempt for good.
  for (let index = 0; index < 4; index += 1) {
    const expectation = model.call();
    const callsBefore = providerCalls;
    const { settled, elapsed } = await settle(timers, () => Promise.resolve(session.close(callerInput())), AGENT_CLEANUP_DEADLINE_MS + 5_000);
    if (elapsed > AGENT_CLEANUP_DEADLINE_MS) violations.push(`close ${index + 1} after release returned after its deadline (${elapsed} ms)`);
    if (classify(settled) !== expected(expectation)) violations.push(`close ${index + 1} after release: ${classify(settled)}, the model says ${expected(expectation)}`);
    if (providerCalls - callsBefore !== (expectation.providerCall ? 1 : 0)) {
      violations.push(`close ${index + 1} after release made ${providerCalls - callsBefore} provider calls, the model ${expectation.providerCall ? 1 : 0}`);
    }
  }
  if (!model.done && !model.neverSettles) violations.push("the model left the close unfinished after every hold was released");
  if (maxActive > 1) violations.push(`${maxActive} provider closes ran at once`);
  inputsChecked = false;
  await settle(timers, () => Promise.resolve(fixture.registry.dispose()).catch(() => undefined), AGENT_CLEANUP_DEADLINE_MS * 2);
  return violations;
}
