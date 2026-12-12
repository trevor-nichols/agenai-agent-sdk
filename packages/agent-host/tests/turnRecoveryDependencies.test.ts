// ------------------------------------------------------------------------------------------------
//                turnRecoveryDependencies.test.ts - Native turn effects that need session close
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostCleanupError } from "../src/index.js";
import {
  finishDisposal, observe, refusal, sessionId, settlementMarginMs, setup, testOptions, withSession, within,
} from "./support/instrumentedProviders.js";

const requestTimeoutMs = 20;

for (const trigger of ["public interruption", "request deadline"] as const) {
  test(`${trigger} closes the session before joining an interruption that needs it`, testOptions, async () => {
    const approval = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const rescue = Promise.withResolvers<void>();
    const interruptions: string[] = [];
    const effects: string[] = [];
    const { fake, host, open } = await setup({
      host: { limits: { requestTimeoutMs } },
      modify: (instance) => withSession(instance, (session) => ({
        ...session,
        interruption: {
          kind: "supported",
          async interruptTurn({ reason }) {
            interruptions.push(reason);
            const ended = await Promise.race([closed.promise.then(() => true), rescue.promise.then(() => false)]);
            if (!ended) return { status: "failed", error: refusal("fixture_interruption_released") };
            effects.push("interrupt completed");
            return { status: "completed" };
          },
        },
        startTurn(input) {
          return { ...session.startTurn(input), async resolveRequest() {
            return { status: "rejected", requestState: "pending", error: refusal("native_cancel_refused") };
          } };
        },
        async close(input) {
          effects.push("native close entered");
          await session.close(input);
          effects.push("native close confirmed");
          closed.resolve();
        },
      })),
    });
    const session = await open();
    const run = observe(session.run("Ask for an approval the application leaves unanswered.", {
      async onRequest(_request, signal) {
        approval.resolve();
        if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return null;
      },
    }));
    let interrupt: ReturnType<typeof observe<void>> | undefined;
    try {
      await approval.promise;
      if (trigger === "public interruption") interrupt = observe(session.interrupt());
      await within(Promise.all([run.result, interrupt?.result]), requestTimeoutMs + settlementMarginMs,
        `${trigger} waited for an interruption whose completion required a native close.`)
        .finally(() => assert.equal(interruptions[0], trigger === "public interruption" ? "user_requested" : "other"));
      assert.deepEqual(effects, ["native close entered", "native close confirmed", "interrupt completed"]);
      if (interrupt !== undefined) assert.equal((await interrupt.result).status, "fulfilled");
      assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    } finally {
      rescue.resolve();
      await finishDisposal(host);
      await run.result;
      await interrupt?.result;
    }
  });
}

test("close reports a failed native close promptly and its retry unblocks the pending resolver", testOptions, async () => {
  const resolverEntered = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const rescue = Promise.withResolvers<void>();
  const effects: string[] = [];
  let closeAttempts = 0;
  const { fake, host, open } = await setup({
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      interruption: {
        kind: "supported",
        interruptTurn: () => ({ status: "failed", error: refusal("native_interruption_refused") }),
      },
      startTurn(input) {
        return { ...session.startTurn(input), async resolveRequest({ resolution }) {
          assert.equal(resolution.disposition, "canceled");
          resolverEntered.resolve();
          const ended = await Promise.race([closed.promise.then(() => true), rescue.promise.then(() => false)]);
          if (!ended) throw new Error("Fixture stopped the resolver after verification.");
          effects.push("resolver settled");
          return { status: "rejected", requestState: "unavailable", error: refusal("native_session_closed") };
        } };
      },
      async close(input) {
        closeAttempts += 1;
        if (closeAttempts <= 2) {
          effects.push("close failed");
          throw new Error("Native close left the session live.");
        }
        await session.close(input);
        effects.push("close confirmed");
        closed.resolve();
      },
    })),
  });
  const session = await open();
  const run = observe(session.run("Keep a native resolution pending until a close succeeds."));
  try {
    await resolverEntered.promise;
    const closing = observe(session.close());
    const initial = await within(closing.result, 1_000,
      "close() stayed pending after the native close failed, waiting for the resolver it could not release.");
    assert.equal(initial.status, "rejected");
    assert.ok(initial.error instanceof AgentHostCleanupError);
    const beforeRetry = closeAttempts;
    assert.equal(fake.snapshot().closeCounts[sessionId], undefined);

    let cleanup = await within(observe(initial.error.retryCleanup()).result, 1_000,
      "retryCleanup() did not dispatch another native close.");
    assert.ok(closeAttempts > beforeRetry);
    if (cleanup.status === "rejected") {
      const owner = cleanup.error instanceof AgentHostCleanupError ? cleanup.error : initial.error;
      cleanup = await within(observe(owner.retryCleanup()).result, 1_000,
        "The second cleanup retry could not close the native session.");
    }
    assert.equal(cleanup.status, "fulfilled");
    await within(run.result, 1_000, "The run did not settle after the successful native close.");
    assert.deepEqual(effects, ["close failed", "close failed", "close confirmed", "resolver settled"]);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  } finally {
    rescue.resolve();
    await finishDisposal(host);
    await run.result;
  }
});
