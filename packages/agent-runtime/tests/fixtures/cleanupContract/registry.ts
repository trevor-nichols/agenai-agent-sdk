// ------------------------------------------------------------------------------------------------
//                registry.ts - Generated instance disposals driven through the registry and its creation, checked against item 7 - Dependencies: model, clock
// ------------------------------------------------------------------------------------------------

import type { MockTimers } from "node:test";

import { parseAgentInstanceId } from "@agen-ai/agent-protocol";

import {
  AgentProviderRegistryError,
  agentCleanupOwed,
  createAgentProviderRegistry,
  type AgentCleanupOutcome,
  type AgentProviderDriver,
} from "../../../src/index.js";

import { createFakeAgentProvider } from "../../../src/testing/index.js";
import { deferred } from "../hostBindings/harness.js";
import { flush, settle, watch, type Settled } from "./clock.js";
import { CLEANUP_DEADLINE_MS as AGENT_CLEANUP_DEADLINE_MS, OWED_ENTRY_LIMIT, CleanupPortModel, type Behaviour, type Expectation } from "./model.js";

export interface RegistryScenario {
  readonly behaviours: readonly (readonly Behaviour[])[];
  readonly reenter: boolean;
  /** A second disposal called while the first is still under way, which joins it. */
  readonly overlap?: boolean;
  readonly creationFails: boolean;
}

class DisposalFailure extends Error {}

const instanceId = (index: number) => `cleanup-${index}`;
/** The first instance owes the most entries an outcome may hold, so one instance can never crowd out another. */
const owedEntries = (index: number) => index === 0 ? Array.from({ length: 64 }, (_, piece) => `piece ${piece}`) : [`instance ${index} still stopping`];

/** The entries each instance must contribute to an outcome, by what the model expects of it. */
function expectedEntries(expectations: readonly Expectation[]): string[] {
  return expectations.flatMap((expectation, index) => expectation.kind === "owed"
    ? owedEntries(index).map((entry) => `${instanceId(index)}: ${entry}`)
    : expectation.kind === "deadline" ? [`${instanceId(index)}: instance disposal`] : []).sort();
}

const failedIds = (expectations: readonly Expectation[]) =>
  expectations.flatMap((expectation, index) => expectation.kind === "failed_by_provider" || expectation.kind === "contract_failure" ? [instanceId(index)] : []).sort();

/** How a disposal settled against the model's expectations, or what it got wrong. */
function compare(settled: Settled<AgentCleanupOutcome>, expectations: readonly Expectation[], creation: boolean): string | undefined {
  const entries = expectedEntries(expectations);
  const failed = failedIds(expectations);
  const unfinished = expectations.flatMap((expectation, index) => expectation.kind === "complete" ? [] : [instanceId(index)]).sort();
  if (settled.kind === "pending") return "never settled";
  const owedOf = (outcome: AgentCleanupOutcome) => [...outcome?.owed ?? []].sort();
  if (creation || failed.length > 0) {
    if (settled.kind !== "rejected" || !(settled.error instanceof AgentProviderRegistryError)) {
      return `expected a registry error, got ${settled.kind === "rejected" ? String(settled.error) : JSON.stringify(settled.value)}`;
    }
    const error = settled.error;
    const reportedIds = [...error.cleanupFailureInstanceIds].sort();
    if (JSON.stringify(reportedIds) !== JSON.stringify(creation ? unfinished : failed)) return `failed instances ${JSON.stringify(reportedIds)}`;
    if (JSON.stringify(owedOf(error.cleanupOutcome)) !== JSON.stringify(entries)) return `owed entries ${owedOf(error.cleanupOutcome).length} of ${entries.length}`;
    if ((creation ? unfinished.length > 0 : true) !== (typeof error.retryCleanup === "function")) return "owed or failed work without a retry handle";
    return undefined;
  }
  if (settled.kind === "rejected") return `rejected: ${String(settled.error)}`;
  if (JSON.stringify(owedOf(settled.value)) !== JSON.stringify(entries)) return `owed entries ${owedOf(settled.value).length} of ${entries.length}`;
  return undefined;
}

/** One scenario's violations of item 7; empty when the registry held every rule. */
export async function runRegistryScenario(timers: MockTimers, scenario: RegistryScenario): Promise<string[]> {
  const violations: string[] = [];
  const hang = deferred<void>();
  const active = scenario.behaviours.map(() => 0);
  const calls = scenario.behaviours.map(() => 0);
  let maxActive = 0;
  let portSignal: AbortSignal | undefined;
  const drivers: AgentProviderDriver[] = scenario.behaviours.map((behaviours, index) => {
    const fake = createFakeAgentProvider({ providerKey: instanceId(index), instanceId: instanceId(index) });
    return { ...fake.driver, async materialize(definition) {
      const instance = await fake.driver.materialize(definition);
      return { ...instance,
        ...(index === 0 && scenario.reenter ? { authenticationState: { read({ signal } = {}) {
          portSignal = signal;
          return new Promise<never>(() => {});
        } } } : {}),
        async dispose() {
          calls[index]! += 1;
          active[index]! += 1;
          maxActive = Math.max(maxActive, active[index]!);
          try {
            const behaviour = behaviours[calls[index]! - 1] ?? "complete";
            if (behaviour === "owed") return agentCleanupOwed(owedEntries(index));
            if (behaviour === "overflow") return agentCleanupOwed(Array.from({ length: OWED_ENTRY_LIMIT + 1 }, (_, piece) => `piece ${piece}`));
            if (behaviour === "throw") throw new DisposalFailure(`${instanceId(index)} failed to stop`);
            if (behaviour === "hang") await hang.promise;
            if (behaviour === "hang_reject") {
              await hang.promise;
              throw new DisposalFailure(`${instanceId(index)} failed to stop once released`);
            }
            if (behaviour === "never") await new Promise<never>(() => {});
            await instance.dispose();
            return undefined;
          } finally { active[index]! -= 1; }
        } };
    } };
  });
  const definitions = drivers.map((_, index) => createFakeAgentProvider({ providerKey: instanceId(index), instanceId: instanceId(index) }).definition);
  if (scenario.creationFails) {
    const unavailable = createFakeAgentProvider({ providerKey: "cleanup-unavailable", instanceId: "cleanup-unavailable" });
    drivers.push({ ...unavailable.driver, materialize() { throw new Error("The provider is unavailable."); } });
    definitions.push(unavailable.definition);
  }
  const models = scenario.behaviours.map((behaviours) => new CleanupPortModel(behaviours));
  let next: (() => Promise<AgentCleanupOutcome>) | undefined;
  let creationError: unknown;
  const step = async (label: string, call: () => Promise<AgentCleanupOutcome>, creation: boolean) => {
    const expectations = models.map((model) => model.call());
    const before = [...calls];
    const { settled, elapsed } = await settle(timers, call, AGENT_CLEANUP_DEADLINE_MS + 5_000);
    if (elapsed > AGENT_CLEANUP_DEADLINE_MS) violations.push(`${label} returned after its deadline (${elapsed} ms)`);
    expectations.forEach((expectation, index) => {
      if (calls[index]! - before[index]! !== (expectation.providerCall ? 1 : 0)) {
        violations.push(`${label} made ${calls[index]! - before[index]!} calls to ${instanceId(index)}'s dispose, the model ${expectation.providerCall ? 1 : 0}`);
      }
    });
    const wrong = compare(settled as Settled<AgentCleanupOutcome>, expectations, creation);
    if (wrong) violations.push(`${label}: ${wrong}`);
    return { settled, expectations };
  };
  if (scenario.creationFails) {
    const { settled } = await step("creation", () => createAgentProviderRegistry({ drivers, definitions }).then(() => undefined), true);
    creationError = settled.kind === "rejected" ? settled.error : undefined;
    next = creationError instanceof AgentProviderRegistryError ? creationError.retryCleanup : undefined;
  } else {
    const registry = await createAgentProviderRegistry({ drivers, definitions });
    next = registry.dispose;
    if (scenario.reenter) {
      void Promise.resolve(registry.requireInstance(parseAgentInstanceId(instanceId(0))).authenticationState?.read()).catch(() => undefined);
      await flush();
      let reentered: (() => Settled<AgentCleanupOutcome>) | undefined;
      // The listener calls the registry's disposal and the instance's own: neither may start a second provider call.
      const instance = registry.requireInstance(parseAgentInstanceId(instanceId(0)));
      portSignal?.addEventListener("abort", () => {
        reentered = watch(registry.dispose());
        void Promise.resolve(instance.dispose()).catch(() => undefined);
      }, { once: true });
      const { expectations } = await step("disposal 1", registry.dispose, false);
      const wrong = reentered ? compare(reentered(), expectations, false) : "the abort listener never ran";
      if (wrong) violations.push(`the reentered disposal: ${wrong}`);
    }
    if (scenario.overlap) {
      let overlapping: (() => Settled<AgentCleanupOutcome>) | undefined;
      const { expectations } = await step("disposal 1", () => {
        const disposal = registry.dispose();
        const first = watch(disposal);
        // Called once every instance's dispose was entered: while the first is still under way, it joins it.
        void flush().then(() => { if (first().kind === "pending") overlapping = watch(registry.dispose()); });
        return disposal;
      }, false);
      await flush();
      const wrong = overlapping === undefined ? undefined : compare(overlapping(), expectations, false);
      if (wrong) violations.push(`the overlapping disposal: ${wrong}`);
    }
  }
  for (let index = scenario.reenter || scenario.overlap ? 1 : 0; index < 3 && next; index += 1) {
    const retry = next;
    const { settled } = await step(`${scenario.creationFails ? "retry" : "disposal"} ${index + 1}`, retry, false);
    if (scenario.creationFails && settled.kind === "rejected" && settled.error instanceof AgentProviderRegistryError) next = settled.error.retryCleanup;
  }
  if (!next && models.some((model) => !model.done)) violations.push("owed or failed work left without a retry handle");
  hang.resolve();
  await flush();
  for (const model of models) model.releaseHolds();
  // After release the model still decides every call: an instance whose dispose never settles keeps its attempt for good.
  for (let index = 0; index < 4 && next; index += 1) {
    const { settled } = await step(`disposal ${index + 1} after release`, next, false);
    if (settled.kind === "rejected" && settled.error instanceof AgentProviderRegistryError) next = settled.error.retryCleanup;
  }
  if (models.some((model) => !model.done && !model.neverSettles)) violations.push("the model left an instance unfinished after every hold was released");
  if (maxActive > 1) violations.push(`${maxActive} disposals of one instance ran at once`);
  return violations;
}
