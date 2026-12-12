// ------------------------------------------------------------------------------------------------
//                queuedCleanupRetry.test.ts - Concurrent retries share the cleanup a later turn depends on
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { AgentHostCleanupError } from "../src/index.js";
import { finishDisposal, observe, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

test("a retry queued during recovery can be awaited from the next turn's callback", testOptions, async () => {
  const retryCloseEntered = Promise.withResolvers<void>();
  const releaseClose = Promise.withResolvers<void>();
  const releaseCallback = Promise.withResolvers<void>();
  let closeAttempts = 0;
  let callbackRetrySettled = false;
  const { fake, host, open } = await setup({
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      startTurn(input) {
        const turn = session.startTurn(input);
        return { ...turn, outputs: (async function* () {
          for await (const output of turn.outputs) {
            yield output;
            throw new Error("The first native turn failed.");
          }
        })() };
      },
      async close(input) {
        closeAttempts += 1;
        if (closeAttempts <= 2) throw new Error("The native session remains live.");
        retryCloseEntered.resolve();
        await releaseClose.promise;
        await session.close(input);
      },
    })),
  });

  try {
    const session = await open();
    const failed = await observe(session.run("Fail the first turn.")).result;
    const blocked = await observe(session.run("Try a turn before cleanup.")).result;
    assert.equal(failed.status, "rejected");
    assert.ok(failed.error instanceof AgentHostCleanupError);
    assert.equal(blocked.status, "rejected");
    assert.ok(blocked.error instanceof AgentHostCleanupError);
    assert.equal(closeAttempts, 2);

    const retryA = observe(failed.error.retryCleanup());
    await within(retryCloseEntered.promise, 1_000, "The first retry did not enter native close.");
    const ownerB = blocked.error;
    const turn = observe(session.run("Complete a fresh turn.", {
      async onEvent(event) {
        if (event.type !== "turn.started") return;
        const retryFromCallback = ownerB.retryCleanup().then(() => { callbackRetrySettled = true; });
        await Promise.race([retryFromCallback, releaseCallback.promise]);
      },
    }));
    const retryB = observe(ownerB.retryCleanup());
    const settled = Promise.all([retryA.result, retryB.result, turn.result]);
    try {
      await setImmediate();
      assert.equal(retryA.status(), "pending");
      assert.equal(turn.status(), "pending");
      releaseClose.resolve();

      const [a, b, ran] = await within(settled, 1_000, "The later turn stalled awaiting the cleanup retry queued before its callback.");
      assert.equal(a.status, "fulfilled");
      assert.equal(b.status, "fulfilled");
      assert.equal(ran.status, "fulfilled");
      assert.equal(ran.value.outcome, "completed");
      assert.equal(callbackRetrySettled, true);
      assert.equal(closeAttempts, 3);
      assert.equal(fake.snapshot().closeCounts[sessionId], 1);
      assert.deepEqual(fake.snapshot().resumedSessionIds, [sessionId]);
    } finally {
      releaseClose.resolve();
      releaseCallback.resolve();
      await settled;
    }
  } finally {
    releaseClose.resolve();
    await finishDisposal(host);
  }
});
