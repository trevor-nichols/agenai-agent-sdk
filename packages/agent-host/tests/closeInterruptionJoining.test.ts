// ------------------------------------------------------------------------------------------------
//                closeInterruptionJoining.test.ts - Application close owns the native ending beside interruption
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { AgentHostCleanupError, AgentHostError, createInMemoryAgentSessionStore } from "../src/index.js";
import { finishDisposal, observe, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

test("an interruption sent beside an application close observes the close's success", testOptions, async () => {
  const started = Promise.withResolvers<void>();
  const leaveCallback = Promise.withResolvers<void>();
  const closeEntered = Promise.withResolvers<void>();
  const finishClose = Promise.withResolvers<void>();
  const { fake, host, open } = await setup({
    host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withSession(instance, (session) => ({ ...session, async close(input) {
      closeEntered.resolve();
      await finishClose.promise;
      await session.close(input);
    } })),
  });
  const session = await open();
  const run = observe(session.run("Hold the turn while application close begins.", { async onEvent(event) {
    if (event.type !== "turn.started") return;
    started.resolve();
    await leaveCallback.promise;
  } }));

  try {
    await within(started.promise, 500, "The running turn did not reach its first callback.");
    const close = observe(session.close());
    const interrupt = observe(session.interrupt());
    await within(closeEntered.promise, 500, "The application close did not reach the provider.");
    finishClose.resolve();
    leaveCallback.resolve();
    const [closed, interrupted] = await within(Promise.all([close.result, interrupt.result, run.result]), 500,
      "Application close, interruption and the running turn did not settle.");
    assert.equal(closed.status, "fulfilled");
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    const result = interrupted.status === "rejected" && interrupted.error instanceof AgentHostError
      ? interrupted.error.code : interrupted.status;
    assert.equal(result, "fulfilled", "Interruption did not observe the successful native close.");
  } finally {
    finishClose.resolve();
    leaveCallback.resolve();
    await finishDisposal(host);
    await run.result;
  }
});

test("an interruption deadline cannot retry a failed application close without its cleanup owner", testOptions, async (t) => {
  const interruptTimeoutMs = 500;
  const started = Promise.withResolvers<void>();
  const leaveCallback = Promise.withResolvers<void>();
  const interruptEntered = Promise.withResolvers<void>();
  const firstCloseEntered = Promise.withResolvers<void>();
  const failFirstClose = Promise.withResolvers<void>();
  const nativeClosed = Promise.withResolvers<void>();
  let closeAttempts = 0;
  const { fake, host, open } = await setup({
    host: { store: createInMemoryAgentSessionStore(), limits: { interruptTimeoutMs } },
    modify: (instance) => withSession(instance, (session) => ({ ...session,
      interruption: { kind: "supported", async interruptTurn() {
        interruptEntered.resolve();
        await nativeClosed.promise;
        return { status: "completed" };
      } },
      async close(input) {
        closeAttempts += 1;
        if (closeAttempts === 1) {
          firstCloseEntered.resolve();
          await failFirstClose.promise;
          throw new Error("The first close left the session live.");
        }
        await session.close(input);
        nativeClosed.resolve();
      },
    })),
  });
  const session = await open();
  const run = observe(session.run("Hold a native interruption until the session closes.", { async onEvent(event) {
    if (event.type !== "turn.started") return;
    started.resolve();
    await leaveCallback.promise;
  } }));
  let interruption: Promise<unknown> | undefined;

  try {
    await within(started.promise, 500, "The running turn did not reach its first callback.");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const interrupt = observe(session.interrupt());
    interruption = interrupt.result;
    await interruptEntered.promise;
    const close = observe(session.close());
    await firstCloseEntered.promise;
    failFirstClose.resolve();
    const failed = await close.result;
    assert.equal(failed.status, "rejected");
    assert.ok(failed.error instanceof AgentHostCleanupError);
    t.mock.timers.tick(interruptTimeoutMs + 1);
    await setImmediate();
    const beforeRetry = { closeAttempts, interruptedBeforeRepair: interrupt.status() === "fulfilled" };
    t.mock.timers.reset();
    leaveCallback.resolve();
    await within(Promise.all([failed.error.retryCleanup(), interrupt.result, run.result]), 500,
      "The application's cleanup owner did not settle the native close and its dependents.");
    assert.deepEqual(beforeRetry, { closeAttempts: 1, interruptedBeforeRepair: false },
      "The interruption deadline dispatched an unauthorized second native close or reported success before the failed close's retry.");
    assert.equal(closeAttempts, 2);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  } finally {
    t.mock.timers.reset();
    failFirstClose.resolve();
    leaveCallback.resolve();
    await finishDisposal(host);
    await Promise.all([run.result, interruption]);
  }
});
