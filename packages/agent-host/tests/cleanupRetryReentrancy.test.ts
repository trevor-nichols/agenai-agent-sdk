// ------------------------------------------------------------------------------------------------
//                cleanupRetryReentrancy.test.ts - Retrying settled cleanup from a later turn callback
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostCleanupError } from "../src/index.js";
import { finishDisposal, observe, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

test("a settled close retry can be awaited from a later turn's callback", testOptions, async () => {
  const releaseCallback = Promise.withResolvers<void>();
  let closeAllowed = false;
  let retryFinished = false;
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
        if (!closeAllowed) throw new Error("The first native session remains live.");
        await session.close(input);
      },
    })),
  });

  try {
    const session = await open();
    const first = await observe(session.run("Fail the first turn.")).result;
    const second = await observe(session.run("Attempt another turn before cleanup.")).result;
    assert.equal(first.status, "rejected");
    assert.ok(first.error instanceof AgentHostCleanupError);
    assert.equal(second.status, "rejected");
    assert.ok(second.error instanceof AgentHostCleanupError);
    assert.equal(fake.snapshot().closeCounts[sessionId], undefined);

    closeAllowed = true;
    await first.error.retryCleanup();
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);

    const staleRetry = second.error;
    const turn = observe(session.run("Complete a fresh turn.", {
      async onEvent(event) {
        if (event.type !== "turn.started") return;
        // Release the fixture on failure without supplying the result under test.
        await Promise.race([staleRetry.retryCleanup().then(() => { retryFinished = true; }), releaseCallback.promise]);
      },
    }));
    try {
      const outcome = await within(turn.result, 1_000, "The later turn stalled while awaiting a settled cleanup retry in onEvent.");
      assert.equal(retryFinished, true);
      assert.equal(outcome.status, "fulfilled");
      assert.equal(outcome.value.outcome, "completed");
      const native = fake.snapshot();
      assert.deepEqual(native.resumedSessionIds, [sessionId]);
      assert.equal(native.closeCounts[sessionId], 1, "The old retry closed the resumed session.");
    } finally {
      releaseCallback.resolve();
      await turn.result;
    }
  } finally {
    closeAllowed = true;
    await finishDisposal(host);
  }
});
