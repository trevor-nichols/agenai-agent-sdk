// ------------------------------------------------------------------------------------------------
//                storeErrorCauseAuthority.test.ts - Store error causes cannot transfer another session's cleanup
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostCleanupError, AgentHostError, createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { cwd, finishDisposal, observe, sessionId, setup, testOptions, within } from "./support/instrumentedProviders.js";

function ownCallables(error: unknown) {
  const callables: { path: string; invoke: () => unknown }[] = [];
  const visited = new Set<object>();

  function visit(value: unknown, path: string, receiver?: object) {
    if (typeof value === "function") {
      callables.push({ path, invoke: () => Reflect.apply(value, receiver, []) });
      return;
    }
    if (value === null || typeof value !== "object" || visited.has(value)) return;
    visited.add(value);
    for (const key of Reflect.ownKeys(value)) {
      visit(Reflect.get(value, key), `${path}.${String(key)}`, value);
    }
  }

  visit(error, "error");
  return callables;
}

test("a store error's cause cannot expose another session's cleanup authority", testOptions, async () => {
  const sessionB = "store-error-cause:second";
  const memory = createInMemoryAgentSessionStore();
  const closeAttempts: string[] = [];
  let rejectWith: Error | undefined;
  const store: AgentSessionStore = {
    async load(id) {
      if (id === sessionB && rejectWith !== undefined) {
        const error = rejectWith;
        rejectWith = undefined;
        throw error;
      }
      return memory.load(id);
    },
    save: (record, expectedOwner) => memory.save(record, expectedOwner),
    delete: (id, owner) => memory.delete(id, owner),
  };
  const { fake, host, instanceId, open } = await setup({
    host: { store },
    modify(instance) {
      const { adapter } = instance;
      return { ...instance, adapter: { ...adapter, async createSession(input) {
        const native = await adapter.createSession(input);
        return { ...native, async close(closeInput) {
          closeAttempts.push(input.sessionId);
          if (input.sessionId === sessionId && closeAttempts.length === 1) throw new Error("The first session stays live.");
          await native.close(closeInput);
        } };
      } } };
    },
  });
  const openB = () => host.openSession({ instanceId, cwd, sessionId: sessionB });

  try {
    const sessionA = await open();
    const recordA = await memory.load(sessionId);
    assert.equal(recordA?.sessionId, sessionId);
    const failedClose = await observe(sessionA.close()).result;
    assert.equal(failedClose.status, "rejected");
    assert.ok(failedClose.error instanceof AgentHostCleanupError);
    assert.deepEqual(closeAttempts, [sessionId]);
    rejectWith = new Error("Store unavailable", { cause: failedClose.error });

    const rejected = await observe(openB()).result;
    assert.equal(rejected.status, "rejected");
    assert.equal(rejectWith, undefined, "The store must reject the second session's load exactly once.");
    const callables = ownCallables(rejected.error);
    const reopened = await observe(openB()).result;
    await within(Promise.all(callables.map(({ invoke }) => observe(Promise.resolve().then(invoke)).result)),
      1_000, "A callable reachable from the store rejection did not settle.");

    const reopenResult = reopened.status === "fulfilled" ? reopened.value.sessionId
      : reopened.error instanceof AgentHostError ? reopened.error.code : reopened.status;
    assert.deepEqual({
      callables: callables.map(({ path }) => path), closeAttempts: [...closeAttempts],
      aClosed: fake.snapshot().closeCounts[sessionId] === 1,
      aRecordDeleted: await memory.load(sessionId) === null,
      reopenResult,
    }, { callables: [], closeAttempts: [sessionId], aClosed: false, aRecordDeleted: false, reopenResult: sessionB },
    "The store rejection must be data only, leaving A's native session and record untouched and B's id reusable.");
    assert.deepEqual(await memory.load(sessionId), recordA);
    assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId, sessionB]);

    await failedClose.error.retryCleanup();
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.equal(await memory.load(sessionId), null);
  } finally {
    await finishDisposal(host);
  }
});
