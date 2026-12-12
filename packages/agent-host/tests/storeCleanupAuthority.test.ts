// ------------------------------------------------------------------------------------------------
//                storeCleanupAuthority.test.ts - Store failures cannot transfer session cleanup authority
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostCleanupError, AgentHostError, createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { cwd, finishDisposal, observe, sessionId, setup, testOptions, within } from "./support/instrumentedProviders.js";

test("a cleanup error thrown by the store cannot fence another session or close the original one", testOptions, async () => {
  const sessionB = "store-cleanup-authority:second";
  const memory = createInMemoryAgentSessionStore();
  const closeAttempts: string[] = [];
  let rejectLoadWith: AgentHostCleanupError | undefined;
  let rejectedLoads = 0;
  const store: AgentSessionStore = {
    async load(id) {
      if (id === sessionB && rejectLoadWith !== undefined) {
        const error = rejectLoadWith;
        rejectLoadWith = undefined;
        rejectedLoads += 1;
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
        return { ...native, async close(close) {
          closeAttempts.push(input.sessionId);
          if (input.sessionId === sessionId && closeAttempts.length === 1) throw new Error("The first session remains live.");
          await native.close(close);
        } };
      } } };
    },
  });
  const openB = () => host.openSession({ instanceId, cwd, sessionId: sessionB });

  try {
    const sessionA = await open();
    const failedClose = await observe(sessionA.close()).result;
    assert.equal(failedClose.status, "rejected");
    assert.ok(failedClose.error instanceof AgentHostCleanupError);
    assert.deepEqual(closeAttempts, [sessionId]);
    rejectLoadWith = failedClose.error;

    const first = await observe(openB()).result;
    const second = await observe(openB()).result;
    assert.equal(rejectedLoads, 1);
    if (first.status === "rejected" && first.error instanceof AgentHostCleanupError) {
      await within(observe(first.error.retryCleanup()).result, 1_000, "Retrying the second session's error did not settle.");
    }

    const secondResult = second.status === "rejected" && second.error instanceof AgentHostError ? second.error.code : second.status;
    assert.deepEqual({ secondResult, closeAttempts, nativeClosedA: fake.snapshot().closeCounts[sessionId] }, {
      secondResult: "fulfilled", closeAttempts: [sessionId], nativeClosedA: undefined,
    }, "A store rejection for the second session must leave its id reusable and the first session's cleanup untouched.");

    assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId, sessionB]);
    await failedClose.error.retryCleanup();
    assert.deepEqual(closeAttempts, [sessionId, sessionId]);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.equal(await memory.load(sessionId), null);
    assert.equal((await memory.load(sessionB))?.sessionId, sessionB);
  } finally {
    await finishDisposal(host);
  }
});
