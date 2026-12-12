// ------------------------------------------------------------------------------------------------
//                parkedRecordOwnership.test.ts - Stale conditional-write acknowledgements across hosts
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { hostError, observe, sessionId, setup, testOptions, withSession } from "./support/instrumentedProviders.js";

test("a parked handle cannot resume natively if another host takes over before its write acknowledgement", testOptions, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const idleTtlMs = 1_000;
  const parked = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  const memory = createInMemoryAgentSessionStore();
  const store: AgentSessionStore = {
    ...memory,
    async save(record, expectedOwner) {
      await memory.save(record, expectedOwner);
      if (expectedOwner !== null) {
        committed.resolve();
        await acknowledge.promise;
      }
    },
    delete: (id, owner) => memory.delete(id, owner),
  };
  const a = await setup({
    host: { store, limits: { idleTtlMs } },
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      async close(input) {
        await session.close(input);
        if (input.reason === "idle") parked.resolve();
      },
    })),
  });
  const b = await setup({ host: { store: memory } });

  try {
    const original = await a.open();
    t.mock.timers.tick(idleTtlMs);
    await parked.promise;
    assert.equal(a.fake.snapshot().closeCounts[sessionId], 1);
    const stale = observe(original.run("Attempt a turn from the parked handle."));
    await committed.promise;
    const previous = await memory.load(sessionId);
    assert.ok(previous);
    assert.equal(stale.status(), "pending");

    const replacement = await b.host.resumeSession(sessionId);
    const owned = await memory.load(sessionId);
    assert.ok(owned);
    assert.notEqual(owned.owner, previous.owner);
    assert.deepEqual(b.fake.snapshot().resumedSessionIds, [sessionId]);
    const before = await replacement.run("Complete a turn before acknowledging A's write.");
    acknowledge.resolve();

    const result = await stale.result;
    const after = await replacement.run("Complete a second turn after A resumes its call.");
    assert.deepEqual([before.outcome, after.outcome], ["completed", "completed"]);
    assert.deepEqual(b.fake.snapshot().turnIds, [before.turnId, after.turnId]);
    assert.equal(b.fake.snapshot().closeCounts[sessionId], undefined);
    assert.equal((await memory.load(sessionId))?.owner, owned.owner);
    await replacement.close();
    assert.equal(await memory.load(sessionId), null);

    const native = a.fake.snapshot();
    assert.deepEqual({ status: result.status, resumes: native.resumedSessionIds, turns: native.turnIds },
      { status: "rejected", resumes: [], turns: [] },
      "An acknowledgement that arrived after takeover must not authorize a native resume or turn.");
    assert.equal(result.status, "rejected");
    assert.ok(hostError("agent_host_session_superseded")(result.error));
  } finally {
    acknowledge.resolve();
    await Promise.all([a.host.dispose(), b.host.dispose()]);
  }
});
