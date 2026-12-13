// ------------------------------------------------------------------------------------------------
//                registryConstructionCleanup.test.ts - A failed construction keeps the instances it could not finish disposing
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import {
  agentCleanupOwed,
  AgentProviderRegistryCleanupError,
  AgentProviderRegistryError,
  createAgentProviderRegistry,
  type AgentCleanupOutcome,
  type AgentProviderDriver,
} from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";

/** Two instances: the first materializes and answers its disposals with `dispose`, the second's materialization throws. */
function failingConstruction(dispose: (attempt: number) => AgentCleanupOutcome | "fail") {
  const first = createFakeAgentProvider({ providerKey: "rollback-first", instanceId: "rollback-first-instance" });
  const second = createFakeAgentProvider({ providerKey: "rollback-second", instanceId: "rollback-second-instance" });
  const disposals = { attempted: 0, done: 0 };
  const firstDriver: AgentProviderDriver = { ...first.driver, async materialize(definition) {
    const instance = await first.driver.materialize(definition);
    return { ...instance, dispose: async () => {
      disposals.attempted += 1;
      const answer = dispose(disposals.attempted);
      if (answer === "fail") throw new Error("dispose failed");
      if (answer) return answer;
      await instance.dispose();
      disposals.done += 1;
      return undefined;
    } };
  } };
  const secondDriver: AgentProviderDriver = { ...second.driver, async materialize() { throw new Error("materialization failed"); } };
  const created = createAgentProviderRegistry({
    drivers: [firstDriver, secondDriver], definitions: [first.definition, second.definition],
  });
  return { created, disposals };
}

test("a construction whose rollback disposes every instance throws a plain registry error", async () => {
  const { created, disposals } = failingConstruction(() => undefined);
  const error = await created.then(() => null, (failure: unknown) => failure);
  assert.ok(error instanceof AgentProviderRegistryError);
  assert.equal(error instanceof AgentProviderRegistryCleanupError, false);
  assert.equal(error.code, "instance_materialization_failed");
  assert.equal(error.retryCleanup, undefined);
  assert.deepEqual(disposals, { attempted: 1, done: 1 });
});

test("a construction that cannot dispose a materialized instance hands it to retryCleanup, and a failed retry hands on its own", async () => {
  const { created, disposals } = failingConstruction((attempt) => attempt <= 2 ? "fail" : undefined);
  const error = await created.then(() => null, (failure: unknown) => failure);
  assert.ok(error instanceof AgentProviderRegistryCleanupError);
  assert.equal(error.code, "instance_materialization_failed");
  assert.deepEqual(error.cleanupFailureInstanceIds, ["rollback-first-instance"]);
  assert.deepEqual(disposals, { attempted: 1, done: 0 });

  const again = await error.retryCleanup().then(() => null, (failure: unknown) => failure);
  assert.ok(again instanceof AgentProviderRegistryCleanupError);
  assert.equal(again.code, "instance_cleanup_failed");
  assert.deepEqual(again.cleanupFailureInstanceIds, ["rollback-first-instance"]);
  assert.deepEqual(disposals, { attempted: 2, done: 0 });

  assert.equal(await again.retryCleanup(), undefined);
  assert.deepEqual(disposals, { attempted: 3, done: 1 });

  assert.equal(await error.retryCleanup(), undefined);
  assert.deepEqual(disposals, { attempted: 3, done: 1 });
});

test("a construction whose rollback leaves work owed throws the cleanup error, and its retry drives the disposal again", async () => {
  const { created, disposals } = failingConstruction((attempt) => attempt === 1 ? agentCleanupOwed(["still stopping"]) : undefined);
  const error = await created.then(() => null, (failure: unknown) => failure);
  assert.ok(error instanceof AgentProviderRegistryCleanupError);
  assert.deepEqual(error.cleanupFailureInstanceIds, ["rollback-first-instance"]);
  assert.deepEqual(error.cleanupOutcome, agentCleanupOwed(["rollback-first-instance: still stopping"]));
  assert.equal(await error.retryCleanup(), undefined);
  assert.deepEqual(disposals, { attempted: 2, done: 1 });
});

test("a construction's rollback starts every materialized instance's disposal at once", async () => {
  const instances = ["rollback-a", "rollback-b"].map((name) => createFakeAgentProvider({ providerKey: name, instanceId: `${name}-instance` }));
  const failing = createFakeAgentProvider({ providerKey: "rollback-c", instanceId: "rollback-c-instance" });
  const release = Promise.withResolvers<void>();
  const entered = instances.map(() => Promise.withResolvers<void>());
  const drivers: AgentProviderDriver[] = instances.map((fake, index) => ({ ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, dispose: async () => {
      entered[index]!.resolve();
      await release.promise;
      await instance.dispose();
    } };
  } }));
  drivers.push({ ...failing.driver, async materialize() { throw new Error("materialization failed"); } });
  const created = createAgentProviderRegistry({
    drivers, definitions: [...instances.map((fake) => fake.definition), failing.definition],
  }).then(() => null, (failure: unknown) => failure);
  try {
    let timer: NodeJS.Timeout | undefined;
    const sequential = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("A held disposal kept another instance's disposal from starting.")), 1_000);
    });
    await Promise.race([Promise.all(entered.map(({ promise }) => promise)), sequential]).finally(() => clearTimeout(timer));
  } finally {
    release.resolve();
  }
  const error = await created;
  assert.ok(error instanceof AgentProviderRegistryError);
  assert.equal(error instanceof AgentProviderRegistryCleanupError, false);
  assert.deepEqual(instances.map((fake) => fake.snapshot().instanceDisposeCount), [1, 1]);
});
