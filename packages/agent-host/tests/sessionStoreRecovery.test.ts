// ------------------------------------------------------------------------------------------------
//                sessionStoreRecovery.test.ts - Native cleanup across store acknowledgements and read failures
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentProviderSessionCleanupError } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError, createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { finishDisposal, hostError, observe, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

test("disposal retries failed native opening cleanup even before the store acknowledges its save", testOptions, async () => {
  const saveCommitted = Promise.withResolvers<void>();
  const acknowledgeSave = Promise.withResolvers<void>();
  const nativeOpened = Promise.withResolvers<void>();
  const failOpening = Promise.withResolvers<void>();
  const memory = createInMemoryAgentSessionStore();
  const effects: string[] = [];
  let cleanupAttempts = 0;
  const store: AgentSessionStore = {
    ...memory,
    async save(record, expectedOwner) {
      await memory.save(record, expectedOwner);
      saveCommitted.resolve();
      await acknowledgeSave.promise;
    },
    delete: (id, owner) => memory.delete(id, owner),
  };
  const { fake, host, open } = await setup({
    host: { store },
    modify(instance) {
      const { adapter } = instance;
      return {
        ...instance,
        async dispose() {
          effects.push("instance disposed");
          await instance.dispose();
        },
        adapter: { ...adapter, async createSession(input) {
          const session = await adapter.createSession(input);
          nativeOpened.resolve();
          await failOpening.promise;
          throw createAgentProviderSessionCleanupError({
            openingInput: input,
            providerKey: instance.capabilities.providerKey,
            errors: [new Error("Opening left a native session to clean up.")],
            async retryCleanup() {
              cleanupAttempts += 1;
              await session.close({ reason: "error" });
              effects.push("native session closed");
            },
          });
        } },
      };
    },
  });
  const opening = observe(open());

  try {
    await Promise.all([saveCommitted.promise, nativeOpened.promise]);
    const first = observe(host.dispose());
    failOpening.resolve();
    const reported = await within(first.result, 1_000, "Disposal did not report the opening's native fence while its save was held.");
    assert.equal(reported.status, "rejected");
    assert.ok(reported.error instanceof AgentHostCleanupError);
    assert.equal(fake.snapshot().instanceDisposeCount, 0);
    assert.equal((await memory.load(sessionId))?.sessionId, sessionId);

    const retry = observe(reported.error.retryCleanup());
    await setImmediate();
    const second = observe(host.dispose());
    acknowledgeSave.resolve();
    const [, disposed] = await Promise.all([retry.result, second.result]);
    const attemptsBeforeFurtherRetry = cleanupAttempts;
    await finishDisposal(host, Promise.resolve(disposed));
    assert.equal((await opening.result).status, "rejected");
    assert.equal(await memory.load(sessionId), null);
    assert.deepEqual(effects, ["native session closed", "instance disposed"]);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);

    assert.ok(attemptsBeforeFurtherRetry > 0,
      `Disposal ${disposed.status} after the store acknowledged the save with zero native cleanup attempts.`);
  } finally {
    failOpening.resolve();
    acknowledgeSave.resolve();
    await opening.result;
    await finishDisposal(host);
  }
});

test("a transient read-back error after a parked claim leaves the handle able to run and delete its record", testOptions, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const idleTtlMs = 1_000;
  const parked = Promise.withResolvers<void>();
  const memory = createInMemoryAgentSessionStore();
  const storeError = new Error("The store briefly could not read back the committed owner.");
  let failReadBack = false;
  let readBackFailures = 0;
  const committedOwners: string[] = [];
  const store: AgentSessionStore = {
    ...memory,
    async save(record, expectedOwner) {
      await memory.save(record, expectedOwner);
      if (expectedOwner === null) return;
      committedOwners.push(record.owner);
      if (committedOwners.length === 1) failReadBack = true;
    },
    async load(id) {
      if (failReadBack) {
        failReadBack = false;
        readBackFailures += 1;
        throw storeError;
      }
      return memory.load(id);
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
    const session = await open();
    const original = await memory.load(sessionId);
    assert.ok(original);
    t.mock.timers.tick(idleTtlMs);
    await parked.promise;
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);

    const first = await observe(session.run("Acquire the parked record.")).result;
    assert.equal(readBackFailures, 1);
    assert.ok(committedOwners[0]);
    assert.notEqual(committedOwners[0], original.owner);
    assert.ok(await memory.load(sessionId));
    if (first.status === "rejected") {
      assert.ok(hostError("agent_host_store_failed")(first.error), "A store rejection reaches the application as host-owned data.");
      assert.equal((first.error as AgentHostError).store?.message, storeError.message);
    } else assert.equal(first.value.outcome, "completed");

    const next = await observe(session.run("Use the committed claim after the store recovered.")).result;
    const close = await observe(session.close()).result;
    const native = fake.snapshot();
    const status = (result: typeof next | typeof close) => result.status === "fulfilled" ? "fulfilled"
      : hostError("agent_host_session_superseded")(result.error) ? "agent_host_session_superseded" : String(result.error);
    assert.deepEqual({ next: status(next), close: status(close), record: (await memory.load(sessionId))?.sessionId ?? null },
      { next: "fulfilled", close: "fulfilled", record: null },
      "A transient read-back failure must not make the handle lose the ownership it just committed.");
    assert.equal(next.status, "fulfilled");
    assert.equal(next.value.outcome, "completed");
    assert.deepEqual(native.resumedSessionIds, [sessionId]);
    assert.equal(native.closeCounts[sessionId], 2);
  } finally {
    await finishDisposal(host);
  }
});
