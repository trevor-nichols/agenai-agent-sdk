// ------------------------------------------------------------------------------------------------
//                run.ts - One scenario of the cleanup alphabet through the runtime's public entry points, against its exact outcome - Dependencies: alphabet, harness, clock
// ------------------------------------------------------------------------------------------------

import type { MockTimers } from "node:test";

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import {
  AgentProviderRegistryError, AgentProviderSessionCleanupError, agentCleanupOwed, createAgentEventOutput, createAgentProviderRegistry,
  type AgentProviderSession,
} from "../../../src/index.js";
import { createFakeAgentProvider } from "../../../src/testing/index.js";
import { createHarness, deferred } from "../hostBindings/harness.js";
import { scenario as interactionScenario } from "../sessionInteractions.js";
import { flush, watch, type Settled } from "../cleanupContract/clock.js";
import { DEADLINE_MS, expected, type Expected, type OutcomeKind, type Scenario } from "./alphabet.js";

class ProviderFailure extends Error {}
export const LISTENER_ERROR = "the stop's listener threw";
const callerReason = () => new DOMException("The caller canceled its close.", "AbortError");

const operation = (name: string) => ({
  invocation: { invocationId: parseAgentOperationInvocationId(name), operationId: parseAgentOperationId("fake.session.reset"), expectedRevision: 1, values: [] },
  observationTurnId: parseAgentTurnId(`${name}-observer`),
});

/** A call's settlement and exactly when, from its entry: immediately before, at and after its deadline. */
async function exactly<Value>(timers: MockTimers, call: () => Promise<Value>): Promise<Readonly<{ settled: Settled<Value>; at: number | undefined }>> {
  const entry = Date.now();
  const state = watch(new Promise<Value>((resolve) => { resolve(call()); }));
  await flush();
  for (const offset of [DEADLINE_MS - 1, DEADLINE_MS, DEADLINE_MS + 1, 2 * DEADLINE_MS + 1]) {
    if (state().kind !== "pending") break;
    const step = entry + offset - Date.now();
    if (step > 0) timers.tick(step);
    await flush();
  }
  const settled = state();
  return { settled, at: settled.kind === "pending" ? undefined : settled.at - entry };
}

/** What a call returned, in the alphabet's terms; `the caller` is the error it must return itself. */
function kindOf(settled: Settled<unknown>, caller: unknown): OutcomeKind | string {
  if (settled.kind === "pending") return "pending";
  if (settled.kind === "fulfilled") {
    const value = settled.value as { kind?: string; owed?: readonly string[] } | undefined;
    if (value === undefined) return "complete";
    if (value.kind === "cleanup_owed" && value.owed?.every((entry) => entry.includes("provider owed"))) return "owed";
    if (value.kind === "cleanup_owed") return "deadline";
    return `internal: ${JSON.stringify(value)}`;
  }
  const error = settled.error;
  if (error === caller) return "caller_error";
  if (error instanceof TypeError && /reason/u.test(error.message)) return "invalid_reason";
  if (error instanceof ProviderFailure || error instanceof AgentProviderRegistryError) return "provider_failure";
  if (error instanceof AgentProviderSessionCleanupError) {
    if (error.errors.some((cause) => cause instanceof ProviderFailure)) return "provider_failure";
    if (error.errors.some((cause) => cause instanceof Error && /before its deadline/u.test(cause.message))) return "deadline";
  }
  return `internal: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
}

function check(violations: string[], label: string, actual: Readonly<{ settled: Settled<unknown>; at: number | undefined }>, kind: OutcomeKind, at: number, caller: unknown) {
  const got = kindOf(actual.settled, caller);
  if (got !== kind) violations.push(`${label}: ${got}, the model says ${kind}`);
  else if (actual.at !== at) violations.push(`${label} returned at ${actual.at ?? "never"} ms, the model says exactly ${at}`);
}

type ObservedCall = { settled: Settled<unknown>; at: number | undefined };
type Reentry = { value?: () => ObservedCall };

interface Hooks { readonly signal: AbortSignal; readonly reenter: () => Promise<unknown>; readonly caller: AbortController }

/** The stop's listeners the scenario names, on the signal the stop aborts. */
function listen(timers: MockTimers, scenario: Scenario, hooks: Hooks, reentered: Reentry) {
  if (scenario.signal === "aborted_in_listener") hooks.signal.addEventListener("abort", () => hooks.caller.abort(new Error("aborted in a listener")), { once: true });
  if (scenario.listener === "slow") hooks.signal.addEventListener("abort", () => timers.tick(DEADLINE_MS), { once: true });
  if (scenario.listener === "reentrant") hooks.signal.addEventListener("abort", () => {
    const entered = Date.now();
    const state = watch(new Promise<unknown>((resolve) => resolve(hooks.reenter())));
    reentered.value = () => {
      const settled = state();
      return { settled, at: settled.kind === "pending" ? undefined : settled.at - entered };
    };
  }, { once: true });
  if (scenario.listener === "throwing") hooks.signal.addEventListener("abort", () => { throw new Error(LISTENER_ERROR); }, { once: true });
}

/** One close scenario: the validated close, the interaction close, and its retry. */
async function runSession(timers: MockTimers, scenario: Scenario, model: Expected): Promise<string[]> {
  const violations: string[] = [];
  const caller = new AbortController();
  const reason = callerReason();
  if (scenario.signal === "aborted") caller.abort(reason);
  const input = { ...(scenario.reason === undefined || scenario.reason === "n/a" ? {} : { reason: scenario.reason as never }), signal: caller.signal };
  const hang = deferred<void>();
  const ended = deferred<void>();
  const providerInputs: { reason: unknown; signal: AbortSignal | undefined }[] = [];
  let lifetime: AbortSignal | undefined;
  let capturing = false;
  const transformSession = (session: AgentProviderSession, context: { sessionId: string }): AgentProviderSession => {
    if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
    const operations = session.operations;
    return { ...session,
      operations: { ...operations,
        listOperations(listInput = {}) {
          if (!capturing) return operations.listOperations(listInput);
          capturing = false;
          lifetime = listInput.signal;
          return new Promise((resolve) => listInput.signal?.addEventListener("abort", () => resolve(operations.listOperations()), { once: true }));
        },
        async invokeOperation(opInput) {
          opInput.onProviderExecutionStarted?.();
          // The application holds this output: the stop refuses it, and the operation goes on until the session closed.
          void Promise.resolve(opInput.onOutput?.(createAgentEventOutput({ protocolVersion: 14, sessionId: context.sessionId as never,
            turnId: opInput.observationTurnId, occurredAt: "2026-11-27T00:00:00.000Z", type: "runtime.warning",
            payload: { code: "cleanup_alphabet", message: "Output the application holds." } }))).catch(() => undefined);
          await ended.promise;
          if (scenario.provider === "throw_after_refusal") throw new ProviderFailure("the operation failed after its output was refused");
          return { invocationId: opInput.invocation.invocationId, status: "completed" as const };
        } },
      async close(closeInput) {
        providerInputs.push({ reason: closeInput.reason, signal: closeInput.signal });
        const behaviour = providerInputs.length === 1 ? scenario.provider : "complete";
        if (behaviour === "owed") return agentCleanupOwed([`provider owed ${providerInputs.length}`]);
        if (behaviour === "throw") throw new ProviderFailure(`provider close ${providerInputs.length} failed`);
        if (behaviour === "hang") await hang.promise;
        ended.resolve();
        await session.close(closeInput);
        return undefined;
      } };
  };
  const interaction = scenario.action !== "validated_close";
  const fixture = interaction ? await interactionScenario({ openingOffer: false, transformSession }) : await createHarness({ transformSession });
  const session = await (interaction ? fixture.open("create", undefined, { interactions: { onRequest() {} } }) : fixture.open("create"));
  if (session.operations.kind !== "supported") throw new Error("The validated session must offer operations.");
  const ops = session.operations;
  let held: (() => Settled<unknown>) | undefined;
  if (model.operation === "abort") {
    held = watch(Promise.resolve(ops.invokeOperation({ ...operation("held-output"),
      // The application's observer is asynchronous and rejects: the runtime must observe it.
      async onProviderExecutionStarted() { throw new Error("the application's execution observer rejected"); },
      onOutput: () => new Promise<void>(() => {}) })));
    await flush();
  }
  const reentered: Reentry = {};
  const reenteredSignal = new AbortController().signal;
  if (scenario.listener !== "none" || scenario.signal === "aborted_in_listener") {
    capturing = true;
    void Promise.resolve(ops.invokeOperation(operation("capture"))).catch(() => undefined);
    await flush();
    if (!lifetime) violations.push("the session's signal never reached the provider");
    else listen(timers, scenario, { signal: lifetime, caller, reenter: () => Promise.resolve(session.close({ reason: "idle", signal: reenteredSignal })) }, reentered);
  }
  const first = await exactly(timers, () => Promise.resolve(session.close(input)));
  check(violations, scenario.action === "retry_cleanup" ? "the close before the retry" : "the close", first, model.kind, model.at, caller.signal.reason);
  if (model.reentered) {
    if (!reentered.value) violations.push("the listener never closed again");
    else {
      if (reentered.value().settled.kind === "pending") {
        timers.tick(model.reentered.at);
        await flush();
      }
      check(violations, "the reentered close", reentered.value(), model.reentered.kind, model.reentered.at, undefined);
    }
  }
  if (scenario.action === "retry_cleanup") {
    const error = first.settled.kind === "rejected" ? first.settled.error : undefined;
    const offered = error instanceof AgentProviderSessionCleanupError ? error : undefined;
    if (model.retry === "none") {
      if (offered) {
        violations.push("a retry was offered where item 7 offers none");
        await exactly(timers, () => Promise.resolve(offered.retryCleanup()).catch(() => undefined));
      }
    } else if (!offered) violations.push("no retry was offered");
    else check(violations, "the retry", await exactly(timers, () => offered.retryCleanup()), model.retry.kind, model.retry.at, reason);
  }
  if (providerInputs.length !== model.providerCalls) violations.push(`${providerInputs.length} provider closes, the model ${model.providerCalls}`);
  for (const [index, received] of providerInputs.entries()) {
    if (received.reason !== input.reason) violations.push(`provider close ${index + 1} changed the first validated reason`);
    if (index === 0 && (!received.signal || received.signal === caller.signal || received.signal === reenteredSignal)) {
      violations.push("provider close did not receive an independent wait signal");
    }
    if (index > 0 && received.signal !== undefined) violations.push("retained cleanup retry acquired an application signal");
  }
  if (held) {
    const outcome = held();
    if (outcome.kind !== "rejected" || !(outcome.error instanceof DOMException) || outcome.error.name !== "AbortError") {
      violations.push(`the operation whose output the stop refused ended ${outcome.kind === "rejected" ? String(outcome.error) : outcome.kind}`);
    }
  }
  hang.resolve();
  ended.resolve();
  await exactly(timers, () => Promise.resolve(fixture.registry.dispose()).catch(() => undefined));
  return violations;
}

/** One disposal scenario: an instance's, or the registry's over two instances whose first holds the listened signal. */
async function runDisposal(timers: MockTimers, scenario: Scenario, model: Expected): Promise<string[]> {
  const violations: string[] = [];
  const ids = scenario.action === "registry_dispose" ? ["first", "second"] : ["first"];
  const fakes = ids.map((id) => createFakeAgentProvider({ providerKey: id, instanceId: id }));
  const hang = deferred<void>();
  let calls = 0;
  let entered: AbortSignal | undefined;
  const registry = await createAgentProviderRegistry({
    definitions: fakes.map(({ definition }) => definition),
    drivers: fakes.map(({ driver }, index) => ({ ...driver, async materialize(definition) {
      const instance = await driver.materialize(definition);
      return { ...instance, async dispose() {
        calls += 1;
        if (scenario.provider === "owed") return agentCleanupOwed(["provider owed"]);
        if (scenario.provider === "throw") throw new ProviderFailure("instance dispose failed");
        if (scenario.provider === "hang") await hang.promise;
        return instance.dispose();
      }, ...(index === 0 ? { authenticationState: { read({ signal }: { signal?: AbortSignal } = {}) {
        entered = signal;
        return new Promise<never>(() => {});
      } } } : {}) };
    } })),
  });
  const instance = registry.requireInstance(fakes[0]!.definition.instanceId);
  void Promise.resolve(instance.authenticationState!.read()).catch(() => undefined);
  await flush();
  const act = () => Promise.resolve(scenario.action === "instance_dispose" ? instance.dispose() : registry.dispose());
  const reentered: Reentry = {};
  if (!entered) violations.push("the instance's signal never reached the provider");
  else listen(timers, scenario, { signal: entered, caller: new AbortController(), reenter: act }, reentered);
  check(violations, scenario.action === "instance_dispose" ? "the instance's dispose" : "the registry's dispose", await exactly(timers, act), model.kind, model.at, undefined);
  if (reentered.value) check(violations, "the reentered dispose", reentered.value(), model.kind, model.at, undefined);
  if (calls !== model.providerCalls) violations.push(`${calls} provider disposals, the model ${model.providerCalls}`);
  hang.resolve();
  await exactly(timers, () => Promise.resolve(registry.dispose()).catch(() => undefined));
  return violations;
}

/** One scenario's departures from its exact outcome; empty when the runtime held item 7. */
export function runAlphabetScenario(timers: MockTimers, scenario: Scenario): Promise<string[]> {
  const model = expected(scenario);
  return scenario.action === "instance_dispose" || scenario.action === "registry_dispose" ? runDisposal(timers, scenario, model) : runSession(timers, scenario, model);
}
