// ------------------------------------------------------------------------------------------------
//                cleanupDeadlines.test.ts - Each runtime cleanup owner returns at exactly its 30-second deadline from a provider that never settles - Dependencies: harness, sessionInteractions, clock
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { agentCleanupOwed, AgentProviderSessionCleanupError, createAgentProviderRegistry } from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";
import { flush, watch, type Settled } from "./fixtures/cleanupContract/clock.js";
import { createHarness } from "./fixtures/hostBindings/harness.js";
import { scenario as interactionScenario } from "./fixtures/sessionInteractions.js";

const DEADLINE_MS = 30_000;
const never = () => new Promise<never>(() => {});

/** When `call` settled under fake time, ticked a millisecond at a time across its deadline, and how, from when it began. */
async function returned<Value>(t: TestContext, call: () => Promise<Value>): Promise<Readonly<{ at: number | null; settled: Settled<Value> }>> {
  const began = Date.now();
  const state = watch(call());
  await flush();
  while (state().kind === "pending" && Date.now() - began < DEADLINE_MS + 100) {
    t.mock.timers.tick(Date.now() - began < DEADLINE_MS - 10 ? DEADLINE_MS - 10 - (Date.now() - began) : 1);
    await flush();
  }
  const settled = state();
  return { at: settled.kind === "pending" ? null : settled.at - began, settled };
}

/** Fake time for the whole test, its registries disposed inside it, so no real deadline outlives it. */
function fakeTime(t: TestContext, ...registries: (() => { dispose: () => Promise<unknown> } | undefined)[]) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  t.after(async () => {
    for (const registry of registries) {
      const disposing = registry();
      if (disposing) await returned(t, () => disposing.dispose());
    }
    t.mock.timers.reset();
  });
}

test("a validated close returns at exactly its deadline, with the provider's close still owed", async (t) => {
  const fixture = await createHarness({ transformSession: (session) => ({ ...session, close: never }) });
  fakeTime(t, () => fixture.registry);
  const session = await fixture.open("create");
  const { at, settled } = await returned(t, () => Promise.resolve(session.close({ reason: "shutdown" })));
  assert.deepEqual({ at, owed: settled.kind === "fulfilled" ? settled.value?.owed : settled.kind }, { at: DEADLINE_MS, owed: ["session close: provider close"] });
});

test("an interaction session's close returns at exactly its deadline, failing its cleanup", async (t) => {
  const fixture = await interactionScenario({ openingOffer: false, transformSession: (session) => ({ ...session, close: never }) });
  fakeTime(t, () => fixture.registry);
  const session = await fixture.open("create", undefined, { interactions: { onRequest() {} } });
  const { at, settled } = await returned(t, () => Promise.resolve(session.close({ reason: "shutdown" })));
  assert.deepEqual({ at, failed: settled.kind === "rejected" && settled.error instanceof AgentProviderSessionCleanupError }, { at: DEADLINE_MS, failed: true });
});

test("an instance's disposal and the registry's return at exactly their deadline, the instance's disposal owed", async (t) => {
  const fake = createFakeAgentProvider({ providerKey: "never", instanceId: "never" });
  const registry = await createAgentProviderRegistry({
    definitions: [fake.definition],
    drivers: [{ ...fake.driver, async materialize(definition) { return { ...await fake.driver.materialize(definition), dispose: never }; } }],
  });
  fakeTime(t);
  const owed = agentCleanupOwed(["instance disposal"]);
  const instance = await returned(t, () => Promise.resolve(registry.requireInstance(fake.definition.instanceId).dispose()));
  const whole = await returned(t, () => registry.dispose());
  assert.deepEqual({
    instance: { at: instance.at, outcome: instance.settled.kind === "fulfilled" ? instance.settled.value : instance.settled.kind },
    registry: { at: whole.at, owed: whole.settled.kind === "fulfilled" ? whole.settled.value?.owed : whole.settled.kind },
  }, { instance: { at: DEADLINE_MS, outcome: owed }, registry: { at: DEADLINE_MS, owed: ["never: instance disposal"] } });
});
