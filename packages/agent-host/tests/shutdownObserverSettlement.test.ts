// ------------------------------------------------------------------------------------------------
//                shutdownObserverSettlement.test.ts - Watchers and interruption follow native shutdown settlement
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, createInMemoryAgentSessionStore } from "../src/index.js";
import { finishDisposal, observe, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

test("an authentication watcher stays open until failed host disposal is recovered", testOptions, async () => {
  const retryCloseEntered = Promise.withResolvers<void>();
  const finishClose = Promise.withResolvers<void>();
  const stopWatch = new AbortController();
  let closeAttempts = 0;
  const { fake, host, instanceId, open } = await setup({
    host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withSession(instance, (session) => ({ ...session, async close(input) {
      closeAttempts += 1;
      if (closeAttempts === 1) throw new Error("Native close left the session live.");
      retryCloseEntered.resolve();
      await finishClose.promise;
      await session.close(input);
    } })),
  });
  const watcher = host.watchAuthentication(instanceId, stopWatch.signal)[Symbol.asyncIterator]();
  let watching: Promise<unknown> | undefined;

  try {
    const first = await within(watcher.next(), 500, "The watcher did not return its initial state.");
    assert.equal(first.done, false);
    assert.equal(first.value.phase, "idle");
    const pending = observe(watcher.next());
    watching = pending.result;
    await open();
    assert.equal(pending.status(), "pending");

    const failed = await within(observe(host.dispose()).result, 500, "The failed disposal did not settle.");
    assert.equal(failed.status, "rejected");
    assert.ok(failed.error instanceof AgentHostCleanupError);
    assert.equal(closeAttempts, 1);
    assert.equal(fake.snapshot().instanceDisposeCount, 0);
    const retry = observe(failed.error.retryCleanup());
    await within(retryCloseEntered.promise, 500, "The disposal retry did not reach the native close.");
    await setImmediate();
    const held = pending.status() === "fulfilled" ? await pending.result : undefined;
    const endedBeforeRepair = held?.status === "fulfilled" && held.value.done === true;
    assert.equal(retry.status(), "pending");
    finishClose.resolve();
    assert.equal((await within(retry.result, 500, "The disposal repair did not settle.")).status, "fulfilled");
    const after = await within(pending.result, 500, "The watcher did not settle once disposal finished.");
    assert.equal(after.status, "fulfilled");
    if (!after.value.done) assert.equal((await within(watcher.next(), 500, "The watcher stayed open after disposal.")).done, true);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
    assert.equal(endedBeforeRepair, false, "The watcher returned done before the failed disposal's retry succeeded.");
  } finally {
    finishClose.resolve();
    stopWatch.abort();
    await watching;
    await watcher.return?.();
    await finishDisposal(host);
  }
});

test("interrupt joins a running close even when the provider has no interruption port", testOptions, async () => {
  const started = Promise.withResolvers<void>();
  const releaseCallback = Promise.withResolvers<void>();
  const closeEntered = Promise.withResolvers<void>();
  const finishClose = Promise.withResolvers<void>();
  const defaults = createFakeAgentProvider().capabilities;
  const { fake, host, open } = await setup({
    fake: { capabilities: { ...defaults, turns: { ...defaults.turns, interrupt: false } } }, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withSession(instance, (session) => ({ ...session, async close(input) {
      closeEntered.resolve();
      await finishClose.promise;
      await session.close(input);
    } })),
  });
  const session = await open();
  const run = observe(session.run("Hold the running turn at its first event.", { async onEvent(event) {
    if (event.type !== "turn.started") return;
    started.resolve();
    await releaseCallback.promise;
  } }));

  try {
    await within(started.promise, 500, "The turn did not reach its first event.");
    const close = observe(session.close());
    const interrupt = observe(session.interrupt());
    await within(closeEntered.promise, 500, "The application close did not enter the provider.");
    finishClose.resolve();
    releaseCallback.resolve();
    const [closed, interrupted] = await within(Promise.all([close.result, interrupt.result, run.result]), 500,
      "Close, interrupt and the run did not settle.");
    assert.equal(closed.status, "fulfilled");
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.deepEqual(fake.snapshot().interruptedTurnIds, []);
    const result = interrupted.status === "rejected" && interrupted.error instanceof TypeError ? "TypeError" : interrupted.status;
    assert.equal(result, "fulfilled", "Interrupt requested its own unsupported native operation instead of observing the shared close.");
  } finally {
    finishClose.resolve();
    releaseCallback.resolve();
    await finishDisposal(host);
    await run.result;
  }
});
