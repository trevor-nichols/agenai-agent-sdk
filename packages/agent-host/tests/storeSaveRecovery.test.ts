// ------------------------------------------------------------------------------------------------
//                storeSaveRecovery.test.ts - Record ownership when the store loses a save acknowledgement
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createAgentProviderSessionCleanupError } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { finishDisposal, hostError, observe, sessionId, setup, testOptions, withSession } from "./support/instrumentedProviders.js";

test("failed opening cleanup rolls back a record committed without a save acknowledgement", testOptions, async () => {
  const memory = createInMemoryAgentSessionStore();
  const committedOwners: string[] = [];
  const store: AgentSessionStore = {
    ...memory,
    async save(record, expectedOwner) {
      await memory.save(record, expectedOwner);
      committedOwners.push(record.owner);
      throw new Error("The opening record committed, but the store lost the acknowledgement.");
    },
    delete: (id, owner) => memory.delete(id, owner),
  };
  const { fake, host, open } = await setup({
    host: { store },
    modify(instance) {
      const { adapter } = instance;
      return { ...instance, adapter: { ...adapter, async createSession(input) {
        const session = await adapter.createSession(input);
        throw createAgentProviderSessionCleanupError({
          openingInput: input,
          providerKey: instance.capabilities.providerKey,
          errors: [new Error("Native opening left a session to close.")],
          retryCleanup: async () => { await session.close({ reason: "error" }); },
        });
      } } };
    },
  });

  try {
    const opening = await observe(open()).result;
    assert.equal(opening.status, "rejected");
    assert.ok(opening.error instanceof AgentHostCleanupError);
    assert.equal(committedOwners.length, 1);
    assert.equal((await memory.load(sessionId))?.owner, committedOwners[0]);
    assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
    assert.equal(fake.snapshot().closeCounts[sessionId], undefined);

    await opening.error.retryCleanup();
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.equal((await memory.load(sessionId))?.owner ?? null, null,
      "Retry closed the native opening but left its committed record behind.");
  } finally {
    await finishDisposal(host);
  }
});

test("a parked handle recovers its committed owner after a lost save acknowledgement", testOptions, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const idleTtlMs = 1_000;
  const parked = Promise.withResolvers<void>();
  const memory = createInMemoryAgentSessionStore();
  const storeError = new Error("The parked claim committed, but the store lost the acknowledgement.");
  let unacknowledgedOwner: string | undefined;
  const store: AgentSessionStore = {
    ...memory,
    async save(record, expectedOwner) {
      await memory.save(record, expectedOwner);
      if (expectedOwner !== null && unacknowledgedOwner === undefined) {
        unacknowledgedOwner = record.owner;
        throw storeError;
      }
    },
    delete: (id, owner) => memory.delete(id, owner),
  };
  const { fake, host, open } = await setup({
    host: { store, limits: { idleTtlMs } },
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      async close(input) {
        await session.close(input);
        if (input.reason === "idle") parked.resolve();
      },
    })),
  });

  try {
    const original = await open();
    const storedBeforePark = await memory.load(sessionId);
    assert.ok(storedBeforePark);
    t.mock.timers.tick(idleTtlMs);
    await parked.promise;
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);

    const first = await observe(original.run("Claim the record after parking.")).result;
    assert.ok(unacknowledgedOwner);
    assert.notEqual(unacknowledgedOwner, storedBeforePark.owner);
    if (first.status === "fulfilled") assert.equal(first.value.outcome, "completed");
    else {
      assert.equal(first.error, storeError);
      assert.equal((await memory.load(sessionId))?.owner, unacknowledgedOwner);
    }

    const next = await observe(original.run("Continue after the store recovers.")).result;
    const close = await observe(original.close()).result;
    const describe = (result: typeof next | typeof close) => result.status === "fulfilled" ? "fulfilled"
      : hostError("agent_host_session_superseded")(result.error) ? "agent_host_session_superseded" : String(result.error);
    assert.deepEqual(
      { next: describe(next), close: describe(close), record: (await memory.load(sessionId))?.sessionId ?? null },
      { next: "fulfilled", close: "fulfilled", record: null },
      "A lost acknowledgement cannot supersede the same owner that committed the claim.",
    );
    assert.equal(next.status, "fulfilled");
    assert.equal(next.value.outcome, "completed");
    assert.deepEqual(fake.snapshot().resumedSessionIds, [sessionId]);
    assert.equal(fake.snapshot().closeCounts[sessionId], 2);
  } finally {
    await finishDisposal(host);
  }
});
