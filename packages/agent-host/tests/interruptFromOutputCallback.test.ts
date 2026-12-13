// ------------------------------------------------------------------------------------------------
//                interruptFromOutputCallback.test.ts - Awaiting interruption from the turn's own event handler
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";

import { AgentHostError } from "../src/index.js";
import { finishDisposal, observe, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

test("an accepted interruption awaited by onEvent settles with default host limits", testOptions, async (t) => {
  const accepted = Promise.withResolvers<void>();
  const interrupting = Promise.withResolvers<void>();
  const { fake, host, open } = await setup({
    modify: (instance) => withSession(instance, (session) => {
      const { interruption } = session;
      assert.equal(interruption.kind, "supported");
      return { ...session, interruption: { ...interruption, async interruptTurn(input) {
        const receipt = await interruption.interruptTurn(input);
        assert.equal(receipt.status, "accepted");
        // The fake publishes turn.completed with outcome canceled on the next pull.
        accepted.resolve();
        return receipt;
      } } };
    }),
  });
  const session = await open();
  const watchdog = new AbortController();
  const nativeAccepted = observe(Promise.race([accepted.promise, delay(500, undefined, { signal: watchdog.signal }).then(() => {
    throw new Error("The callback did not dispatch an accepted interruption.");
  })]));
  const interrupt = observe(interrupting.promise);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const run = observe(session.run("Interrupt the turn from its first event.", {
    async onEvent(event) {
      if (event.type !== "turn.started") return;
      const pending = session.interrupt();
      interrupting.resolve(pending);
      await pending;
    },
  }));
  try {
    const receipt = await nativeAccepted.result;
    watchdog.abort();
    if (receipt.status === "rejected") throw receipt.error;
    await setImmediate();
    // Advance past a default interruption timeout without giving real time to a stalled turn.
    t.mock.timers.tick(60_000);
    t.mock.timers.reset();

    const [interrupted, turned] = await within(Promise.all([interrupt.result, run.result]), 500,
      "The callback's interruption and the turn stalled while each waited for the other.");
    assert.equal(interrupted.status, "fulfilled");
    const native = fake.snapshot();
    assert.deepEqual(native.interruptedTurnIds, native.turnIds);
    assert.equal(native.turnIds.length, 1);
    if (turned.status === "fulfilled") assert.equal(turned.value.outcome, "canceled");
    else {
      assert.ok(turned.error instanceof AgentHostError);
      assert.equal(native.closeCounts[sessionId], 1, "The rejected turn must already be closed natively.");
    }
  } finally {
    watchdog.abort();
    t.mock.timers.reset();
    await finishDisposal(host);
    await run.result;
  }
});
