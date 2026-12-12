// ------------------------------------------------------------------------------------------------
//                sessionReuseBoundaries.test.ts - Reuse after forced close or uncertain steering
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { finishDisposal, observe, refusal, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

test("forced native close fences a cached handle even while its turn callback is paused", testOptions, async () => {
  const callbackEntered = Promise.withResolvers<void>();
  const releaseCallback = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const interrupts: string[] = [];
  let callbackFinished = false;
  const { fake, host, open } = await setup({
    host: { limits: { requestTimeoutMs: 20 } },
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      interruption: {
        kind: "supported",
        interruptTurn({ reason }) {
          interrupts.push(reason);
          return { status: "accepted" };
        },
      },
      async close(input) {
        await session.close(input);
        closed.resolve();
      },
    })),
  });
  const session = await open();
  const run = observe(session.run("Pause the application's turn-start callback.", {
    async onEvent(event) {
      if (event.type !== "turn.started") return;
      callbackEntered.resolve();
      await releaseCallback.promise;
      callbackFinished = true;
    },
  }));
  let interrupt: Promise<unknown> | undefined;
  let resume: Promise<unknown> | undefined;
  try {
    await callbackEntered.promise;
    interrupt = observe(session.interrupt()).result;
    await within(closed.promise, 500, "The native close did not follow the accepted interruption's deadline.");
    await setImmediate();
    assert.deepEqual(interrupts, ["user_requested"]);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.equal(callbackFinished, false);

    const resuming = observe(host.resumeSession(sessionId));
    resume = resuming.result;
    await setImmediate();
    if (resuming.status() === "fulfilled") {
      const result = await resuming.result;
      assert.ok(result.status !== "fulfilled" || result.value !== session,
        "resumeSession() returned the cached handle for the already-closed native session.");
    }
  } finally {
    releaseCallback.resolve();
    await finishDisposal(host);
    await Promise.all([run.result, interrupt, resume]);
  }
});

test("a completed turn cannot make its outstanding uncertain steering reusable", testOptions, async () => {
  const callbackEntered = Promise.withResolvers<void>();
  const releaseCallback = Promise.withResolvers<void>();
  const nativeSteered = Promise.withResolvers<void>();
  const readerEnded = Promise.withResolvers<void>();
  const releaseClose = Promise.withResolvers<void>();
  const effects: string[] = [];
  const base = createFakeAgentProvider().capabilities;
  let steeringLive = false;
  const { fake, host, open } = await setup({
    fake: { capabilities: { ...base, requests: { ...base.requests, approval: { kind: "unsupported" } } } },
    modify: (instance) => withSession({
      ...instance,
      async dispose() {
        effects.push(steeringLive ? "instance disposed with steering outstanding" : "instance disposed after steering settled");
        await instance.dispose();
      },
    }, (session) => ({
      ...session,
      steering: {
        kind: "supported",
        async steerTurn() {
          steeringLive = true;
          effects.push("native steer uncertain");
          nativeSteered.resolve();
          return { status: "delivery_uncertain", error: refusal("native_steer_uncertain") };
        },
      },
      startTurn(input) {
        const execution = session.startTurn(input);
        return { ...execution, outputs: (async function* () {
          yield* execution.outputs;
          effects.push("native turn ended");
          readerEnded.resolve();
        })() };
      },
      async close(input) {
        await releaseClose.promise;
        await session.close(input);
        steeringLive = false;
        effects.push("native close settled steering");
      },
    })),
  });
  const session = await open();
  const run = observe(session.run("Finish an approval-free native turn with steering outstanding.", {
    async onEvent(event) {
      if (event.type !== "turn.started") return;
      callbackEntered.resolve();
      await releaseCallback.promise;
    },
  }));
  let steer: Promise<unknown> | undefined;
  let resume: Promise<unknown> | undefined;
  try {
    await callbackEntered.promise;
    assert.ok(session.steer);
    const steering = observe(session.steer("Change direction."));
    steer = steering.result;
    await nativeSteered.promise;
    releaseCallback.resolve();
    await within(readerEnded.promise, 1_000, "The native turn iterator did not naturally finish.");
    await setImmediate();
    assert.equal(steeringLive, true);

    const resuming = observe(host.resumeSession(sessionId));
    resume = resuming.result;
    await setImmediate();
    const resumed = resuming.status() === "fulfilled" ? await resuming.result : undefined;
    const disposal = observe(host.dispose());
    await setImmediate();
    const releasedWhileOutstanding = fake.snapshot().instanceDisposeCount !== 0;
    releaseClose.resolve();
    await finishDisposal(host, disposal.result);

    assert.equal(releasedWhileOutstanding, false);
    assert.deepEqual(effects, ["native steer uncertain", "native turn ended", "native close settled steering", "instance disposed after steering settled"]);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    const receipt = await steering.result;
    assert.equal(receipt.status, "fulfilled");
    assert.equal(receipt.value.status, "delivery_uncertain");
    assert.ok(resumed?.status !== "fulfilled" || resumed.value !== session,
      "resumeSession() returned the cached session while uncertain native steering was outstanding.");
  } finally {
    releaseCallback.resolve();
    releaseClose.resolve();
    await finishDisposal(host);
    await Promise.all([run.result, steer, resume]);
  }
});
