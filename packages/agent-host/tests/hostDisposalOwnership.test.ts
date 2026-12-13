// ------------------------------------------------------------------------------------------------
//                hostDisposalOwnership.test.ts - Shared store handoff and cancellation of owned reads
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostError, createInMemoryAgentSessionStore } from "../src/index.js";
import { observe, sessionId, setup, testOptions, within } from "./support/instrumentedProviders.js";

test("a disposed handle cannot delete the record another host resumed", testOptions, async () => {
  const store = createInMemoryAgentSessionStore();
  const a = await setup({ host: { store } });
  const b = await setup({ host: { store } });
  const stale = await a.open();
  await a.host.dispose();

  assert.equal((await store.load(sessionId))?.sessionId, sessionId);
  assert.deepEqual(a.fake.snapshot().createdSessionIds, [sessionId]);
  assert.equal(a.fake.snapshot().closeCounts[sessionId], 1);
  const resumed = await b.host.resumeSession(sessionId);
  assert.deepEqual(b.fake.snapshot().resumedSessionIds, [sessionId]);

  const staleClose = await observe(stale.close()).result;
  const recordAfterStaleClose = await store.load(sessionId);
  const result = await resumed.run("Use the resumed native session.");
  const nativeBeforeClose = b.fake.snapshot();
  await resumed.close();
  await b.host.dispose();

  assert.equal(result.outcome, "completed");
  assert.deepEqual(nativeBeforeClose.turnIds, [result.turnId]);
  assert.equal(nativeBeforeClose.closeCounts[sessionId], undefined);
  assert.equal(b.fake.snapshot().closeCounts[sessionId], 1);
  assert.equal(await store.load(sessionId), null);
  assert.deepEqual(
    { staleClose: staleClose.status, recordAfterStaleClose: recordAfterStaleClose?.sessionId ?? null },
    { staleClose: "rejected", recordAfterStaleClose: sessionId },
    "The old handle must reject and preserve the resumed session's record.",
  );
  assert.equal(staleClose.status, "rejected");
  assert.ok(staleClose.error instanceof AgentHostError);
});

test("aborting a catalog read reaches the provider and lets disposal settle", testOptions, async () => {
  const entered = Promise.withResolvers<void>();
  const effects: string[] = [];
  const { fake, host, instanceId } = await setup({ modify: (instance) => ({
    ...instance,
    configuration: {
      async listConfiguration({ signal } = {}) {
        assert.ok(signal, "The provider must receive a read signal.");
        try {
          return await new Promise<never>((_, reject) => {
            const abort = () => {
              effects.push("read aborted");
              reject(signal.reason);
            };
            if (signal.aborted) abort();
            else signal.addEventListener("abort", abort, { once: true });
            effects.push("read entered");
            entered.resolve();
          });
        } finally {
          effects.push("read settled");
        }
      },
    },
    async dispose() {
      effects.push("instance disposed");
      await instance.dispose();
    },
  }) });
  const caller = new AbortController();
  const read = observe(host.listConfiguration(instanceId, caller.signal));
  await entered.promise;
  caller.abort();
  const disposal = observe(host.dispose());

  assert.equal((await read.result).status, "rejected");
  assert.deepEqual(await within(disposal.result, 2_000,
    "Disposal stayed pending because the provider's configuration read never observed an abort."),
  { status: "fulfilled", value: undefined });
  assert.deepEqual(effects, ["read entered", "read aborted", "read settled", "instance disposed"]);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
});
