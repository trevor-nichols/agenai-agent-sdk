// ------------------------------------------------------------------------------------------------
//                turnTeardownOwnership.test.ts - Request deadlines, retry fencing and native interruption
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import type { AgentProviderSession } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError } from "../src/index.js";
import {
  finishDisposal,
  observe,
  refusal,
  sessionId,
  settlementMarginMs,
  setup,
  testOptions,
  waitForNativeAbort,
  withSession,
  within,
} from "./support/instrumentedProviders.js";

function withRefusedRequests(session: AgentProviderSession, resolutions?: string[]): AgentProviderSession {
  return {
    ...session,
    startTurn(input) {
      return { ...session.startTurn(input), async resolveRequest({ resolution }) {
        resolutions?.push(resolution.disposition);
        return { status: "rejected", requestState: "pending", error: refusal("native_cancel_refused") };
      } };
    },
  };
}

test("an expired native resolver cannot block the session close it needs to settle", testOptions, async () => {
  const requestTimeoutMs = 20;
  const closeStarted = Promise.withResolvers<void>();
  const rescue = Promise.withResolvers<void>();
  const fixtureCleanup = new AbortController();
  const resolutions: string[] = [];
  let sawAbort = false;
  let closeCalls = 0;
  let resolverSettled = false;
  const { fake, host, open } = await setup({
    host: { limits: { requestTimeoutMs } },
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      interruption: {
        kind: "supported",
        interruptTurn: () => ({ status: "failed", error: refusal("native_interruption_refused") }),
      },
      startTurn(input) {
        return { ...session.startTurn(input), async resolveRequest({ resolution, signal }) {
          assert.ok(signal);
          resolutions.push(resolution.disposition);
          sawAbort = await waitForNativeAbort(signal, fixtureCleanup.signal);
          await Promise.race([closeStarted.promise, rescue.promise]);
          resolverSettled = true;
          throw signal.reason;
        } };
      },
      async close(input) {
        closeCalls += 1;
        closeStarted.resolve();
        await session.close(input);
      },
    })),
  });
  const session = await open();
  const run = observe(session.run("Leave the native request unanswered."));
  try {
    await within(run.result, requestTimeoutMs + settlementMarginMs,
      "run() stayed pending after the resolver observed its abort, with no native close to release it.")
      .finally(() => {
        assert.deepEqual(resolutions, ["canceled"]);
        assert.equal(sawAbort, true);
      });
    assert.equal(closeCalls, 1);
    assert.equal(resolverSettled, true);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  } finally {
    fixtureCleanup.abort();
    rescue.resolve();
    await finishDisposal(host);
    await run.result;
  }
});

test("resume refuses a handle while its failed request-teardown close is being retried", testOptions, async () => {
  const retryEntered = Promise.withResolvers<void>();
  const allowClose = Promise.withResolvers<void>();
  const resolutions: string[] = [];
  const interruptions: string[] = [];
  let closeAttempts = 0;
  const { fake, host, open } = await setup({
    modify: (instance) => withSession(instance, (session) => withRefusedRequests({
      ...session,
      interruption: {
        kind: "supported",
        interruptTurn({ turnId }) {
          interruptions.push(turnId);
          return { status: "failed", error: refusal("native_interruption_refused") };
        },
      },
      async close(input) {
        closeAttempts += 1;
        if (closeAttempts === 1) throw new Error("The first native close left its session live.");
        retryEntered.resolve();
        await allowClose.promise;
        await session.close(input);
      },
    }, resolutions)),
  });
  const session = await open();
  const run = observe(session.run("Leave approval unanswered while native teardown retries."));
  let retry: Promise<unknown> | undefined;
  try {
    const stage = await within(Promise.race([
      retryEntered.promise.then(() => ({ kind: "entered" as const })),
      run.result.then((result) => ({ kind: "settled" as const, result })),
    ]), 1_000, "Request teardown neither retried the native close nor returned a cleanup owner.");
    if (stage.kind === "settled") {
      assert.equal(stage.result.status, "rejected");
      assert.ok(stage.result.error instanceof AgentHostCleanupError);
      retry = observe(stage.result.error.retryCleanup()).result;
    }
    await within(retryEntered.promise, 1_000, "The request teardown did not enter a second native close.");
    assert.equal(closeAttempts, 2);
    assert.equal(fake.snapshot().closeCounts[sessionId], undefined);
    assert.deepEqual(resolutions, ["canceled"]);
    assert.deepEqual(interruptions, fake.snapshot().turnIds);

    const resumed = await within(observe(host.resumeSession(sessionId)).result, 1_000,
      "resumeSession() did not reject while the native close was unsettled.");
    assert.equal(resumed.status, "rejected", "resumeSession() returned a handle for the session being closed.");
    assert.ok(resumed.error instanceof AgentHostError || resumed.error instanceof AgentHostCleanupError);
    assert.deepEqual(fake.snapshot().resumedSessionIds, []);
  } finally {
    allowClose.resolve();
    await finishDisposal(host);
    await run.result;
    await retry;
  }
  assert.equal(fake.snapshot().closeCounts[sessionId], 1);
});

test("public interruption cannot fulfill on acceptance while the native turn still runs", testOptions, async () => {
  const requestEntered = Promise.withResolvers<void>();
  const interruptionEntered = Promise.withResolvers<void>();
  const allowClose = Promise.withResolvers<void>();
  const fixtureCleanup = new AbortController();
  const interrupts: Array<{ turnId: string; reason: string }> = [];
  let requestAborted = false;
  const { fake, host, open } = await setup({
    modify: (instance) => withSession(instance, (session) => withRefusedRequests({
      ...session,
      interruption: {
        kind: "supported",
        interruptTurn({ turnId, reason }) {
          interrupts.push({ turnId, reason });
          interruptionEntered.resolve();
          return { status: "accepted" };
        },
      },
      async close(input) {
        await allowClose.promise;
        await session.close(input);
      },
    })),
  });
  const session = await open();
  const run = observe(session.run("Pause for native approval.", {
    async onRequest(_request, signal) {
      requestEntered.resolve();
      requestAborted = await waitForNativeAbort(signal, fixtureCleanup.signal);
      return null;
    },
  }));
  let interruption: ReturnType<typeof observe<void>> | undefined;
  try {
    await requestEntered.promise;
    interruption = observe(session.interrupt());
    await within(interruptionEntered.promise, 1_000, "The provider did not enter the interruption.");
    await setImmediate();
    const interruptionBeforeClose = interruption.status();
    const turnBeforeClose = run.status();
    const closesBeforeRelease = fake.snapshot().closeCounts[sessionId];

    const disposal = observe(host.dispose());
    allowClose.resolve();
    await finishDisposal(host, disposal.result);
    const [interrupted, turned] = await Promise.all([interruption.result, run.result]);
    assert.equal(turnBeforeClose, "pending");
    assert.equal(closesBeforeRelease, undefined);
    assert.notEqual(interruptionBeforeClose, "fulfilled", "interrupt() fulfilled on an accepted receipt while the native turn was live.");
    if (interruptionBeforeClose === "rejected") {
      assert.equal(interrupted.status, "rejected");
      assert.ok(interrupted.error instanceof AgentHostCleanupError);
    }
    assert.deepEqual(interrupts[0], { turnId: fake.snapshot().turnIds[0], reason: "user_requested" });
    assert.equal(requestAborted, true);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    if (turned.status === "fulfilled") assert.ok(turned.value.outcome === "canceled" || turned.value.outcome === "failed");
    else assert.ok(turned.error instanceof AgentHostError || turned.error instanceof AgentHostCleanupError);
  } finally {
    allowClose.resolve();
    fixtureCleanup.abort();
    await finishDisposal(host);
    await run.result;
    await interruption?.result;
  }
});
