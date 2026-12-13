// ------------------------------------------------------------------------------------------------
//                turnControlCallbackSettlement.test.ts - Turn controls around approval and terminal callbacks
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostError, type AgentHostSteeringResult } from "../src/index.js";
import { finishDisposal, observe, refusal, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

test("a refused interruption rejects before its fallback cancel needs the callback to return", testOptions, async () => {
  const allowClose = Promise.withResolvers<void>();
  const closeSettled = Promise.withResolvers<void>();
  const interrupting = Promise.withResolvers<void>();
  const effects: string[] = [];
  const { fake, host, open } = await setup({
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      interruption: { kind: "supported", interruptTurn() {
        effects.push("interrupt refused");
        return { status: "failed", error: refusal("native_interrupt_refused") };
      } },
      startTurn(input) {
        return { ...session.startTurn(input), async resolveRequest({ resolution }) {
          assert.equal(resolution.disposition, "canceled");
          effects.push("fallback cancel entered");
          await closeSettled.promise;
          effects.push("fallback cancel settled");
          return { status: "rejected", requestState: "unavailable", error: refusal("native_session_closed") };
        } };
      },
      async close(input) {
        await allowClose.promise;
        await session.close(input);
        effects.push("native close settled");
        closeSettled.resolve();
      },
    })),
  });
  const session = await open();
  const interrupt = observe(interrupting.promise);
  const run = observe(session.run("Open an approval and interrupt from its event.", {
    async onRequest(_request, signal) {
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return null;
    },
    async onEvent(event) {
      if (event.type !== "request.opened") return;
      const pending = session.interrupt();
      interrupting.resolve(pending);
      await pending.catch(() => undefined);
    },
  }));

  try {
    const prompt = await observe(within(interrupt.result, 500, "The interruption refusal waited for fallback cancel before close.")).result;
    const beforeClose = [...effects];
    allowClose.resolve();
    const [closed] = await within(Promise.all([observe(session.close()).result, run.result, interrupt.result]), 500,
      "Close did not settle itself, the turn and the held interruption.");
    assert.equal(closed.status, "fulfilled");
    await within(host.dispose(), 500, "Disposal did not settle after close.");
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
    assert.equal(beforeClose[0], "interrupt refused");
    assert.ok(!beforeClose.includes("native close settled"));
    assert.deepEqual(effects.slice(-2), ["native close settled", "fallback cancel settled"]);
    if (prompt.status === "rejected") throw prompt.error;
    assert.equal(prompt.value.status, "rejected");
    assert.ok(prompt.value.error instanceof AgentHostError);
    assert.equal(prompt.value.error.failure?.code, "native_interrupt_refused");
  } finally {
    allowClose.resolve();
    closeSettled.resolve();
    await finishDisposal(host);
    await run.result;
  }
});

test("steering refused before native dispatch leaves the completed session reusable", testOptions, async () => {
  const requestOpened = Promise.withResolvers<void>();
  const finishRequest = Promise.withResolvers<void>();
  const { fake, host, open } = await setup();
  const session = await open();
  const run = observe(session.run("Open approval before steering.", {
    async onRequest() {
      requestOpened.resolve();
      await finishRequest.promise;
      return null;
    },
  }));

  try {
    await within(requestOpened.promise, 500, "The fake did not open its approval request.");
    assert.ok(session.steer);
    const steered: AgentHostSteeringResult = await within(session.steer("Steer while approval is open."), 500,
      "Steering did not settle while the approval was open.");
    finishRequest.resolve();
    const first = await within(run.result, 500, "The approval turn did not complete.");
    assert.equal(first.status, "fulfilled");
    assert.equal(first.value.outcome, "completed");
    const second = await within(session.run("Run on the same native session."), 500, "The session could not run its next turn.");
    assert.equal(second.outcome, "completed");
    const native = fake.snapshot();
    assert.deepEqual({ steering: steered.status, closed: native.closeCounts[sessionId], resumes: native.resumedSessionIds },
      { steering: "rejected", closed: undefined, resumes: [] }, "A pre-dispatch steering refusal must not retire the native session.");
    assert.deepEqual(native.steeringInputs, []);
    assert.deepEqual(native.turnIds, [first.value.turnId, second.turnId]);
  } finally {
    finishRequest.resolve();
    await finishDisposal(host);
    await run.result;
  }
});

test("interrupting from turn.completed settles without closing the native session", testOptions, async () => {
  const { fake, host, open } = await setup();
  const session = await open();
  const interrupting = Promise.withResolvers<void>();
  const interrupt = observe(interrupting.promise);
  const run = observe(session.run("Interrupt after the terminal event.", {
    async onEvent(event) {
      if (event.type !== "turn.completed") return;
      const pending = session.interrupt();
      interrupting.resolve(pending);
      await pending;
    },
  }));

  try {
    const [interrupted, turned] = await within(Promise.all([interrupt.result, run.result]), 500,
      "Interrupt from turn.completed held the terminal callback and the turn open.");
    assert.equal(interrupted.status, "fulfilled");
    assert.equal(turned.status, "fulfilled");
    assert.equal(turned.value.outcome, "completed");
    const native = fake.snapshot();
    assert.deepEqual(native.turnIds, [turned.value.turnId]);
    assert.deepEqual(native.interruptedTurnIds, []);
    assert.equal(native.closeCounts[sessionId], undefined);
  } finally {
    await finishDisposal(host);
    await run.result;
  }
});
