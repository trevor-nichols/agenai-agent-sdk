// ------------------------------------------------------------------------------------------------
//                turnEffectRecovery.test.ts - Uncertain turn effects preserve native cleanup ownership
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createFakeAgentProvider, type FakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, createInMemoryAgentSessionStore, type AgentHost } from "../src/index.js";
import { finishDisposal, observe, refusal, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

function withoutApproval() {
  const capabilities = createFakeAgentProvider().capabilities;
  return { ...capabilities, requests: { ...capabilities.requests, approval: { kind: "unsupported" } } } as const;
}

async function assertRecoveredTurn(host: AgentHost, fake: FakeAgentProvider, uncertainEffect: string) {
  const resumed = await within(host.resumeSession(sessionId), 500, "Resume did not settle after the first turn ended.");
  const next = await within(observe(resumed.run("Run after recovery.")).result, 500, "The next turn did not settle.");
  assert.equal(next.status, "fulfilled", `Resume returned a handle fenced by ${uncertainEffect}.`);
  assert.equal(next.value.outcome, "completed");
  const native = fake.snapshot();
  assert.equal(native.closeCounts[sessionId], 1);
  assert.deepEqual([...native.createdSessionIds, ...native.resumedSessionIds], [sessionId, sessionId]);
}

test("a natural turn end after a thrown native interruption leaves a usable resumed session", testOptions, async () => {
  const started = Promise.withResolvers<void>();
  const allowCompletion = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  const { fake, host, open } = await setup({
    fake: { capabilities: withoutApproval() }, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withSession(instance, (session) => ({ ...session,
      interruption: { kind: "supported", interruptTurn() {
        interrupted.resolve();
        throw new Error("Native interruption lost its acknowledgement after dispatch.");
      } },
    })),
  });
  const session = await open();
  let nativeCompleted = false;
  const run = observe(session.run("Finish despite interruption uncertainty.", { async onEvent(event) {
    if (event.type === "turn.started") {
      started.resolve();
      await allowCompletion.promise;
    }
    if (event.type === "turn.completed") nativeCompleted = event.payload.outcome === "completed";
  } }));

  try {
    await within(started.promise, 500, "The first turn did not start.");
    const interrupt = observe(session.interrupt());
    await within(interrupted.promise, 500, "The interruption did not reach the native provider.");
    allowCompletion.resolve();
    await within(Promise.all([interrupt.result, run.result]), 500, "The interrupted turn did not end naturally.");
    assert.equal(nativeCompleted, true);
    await assertRecoveredTurn(host, fake, "the uncertain native interruption");
  } finally {
    allowCompletion.resolve();
    await finishDisposal(host);
    await run.result;
  }
});

test("an uncertain approval receipt after native cancellation leaves a usable resumed session", testOptions, async () => {
  const nativeCanceled = Promise.withResolvers<void>();
  const effects: string[] = [];
  const { fake, host, open } = await setup({
    host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withSession(instance, (session) => {
      const { interruption } = session;
      assert.equal(interruption.kind, "supported");
      return { ...session, startTurn(input) {
        return { ...session.startTurn(input), async resolveRequest({ resolution }) {
          assert.equal(resolution.disposition, "selected");
          effects.push("native approval response entered");
          // The fake's native turn ends independently while its approval response is still in flight.
          await interruption.interruptTurn({ turnId: input.turnId, reason: "other" });
          await nativeCanceled.promise;
          effects.push("uncertain approval receipt returned");
          return { status: "delivery_uncertain", error: refusal("approval_delivery_uncertain") };
        } };
      } };
    }),
  });
  const session = await open();
  const run = observe(session.run("Resolve an approval while the native turn cancels.", {
    async onRequest(request) {
      assert.equal(request.requestKind, "approval");
      const option = request.options[0];
      assert.ok(option);
      return { requestKind: "approval", requestId: request.requestId, disposition: "selected", optionId: option.optionId };
    },
    onEvent(event) {
      if (event.type !== "turn.completed" || event.payload.outcome !== "canceled") return;
      effects.push("native turn canceled");
      nativeCanceled.resolve();
    },
  }));

  try {
    await within(run.result, 500, "The canceled turn did not join its uncertain approval receipt.");
    assert.deepEqual(effects, ["native approval response entered", "native turn canceled", "uncertain approval receipt returned"]);
    await assertRecoveredTurn(host, fake, "the uncertain approval receipt");
  } finally {
    nativeCanceled.resolve();
    await finishDisposal(host);
    await run.result;
  }
});

test("a callback failure exposes or recovers a failed close that native steering is waiting on", testOptions, async () => {
  const steeringEntered = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const effects: string[] = [];
  const callbackError = new Error("The application callback failed after dispatching steering.");
  let closeAttempts = 0;
  const { fake, host, open } = await setup({
    fake: { capabilities: withoutApproval() }, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withSession(instance, (session) => ({ ...session,
      steering: { kind: "supported", async steerTurn() {
        effects.push("steering dispatched");
        steeringEntered.resolve();
        await closed.promise;
        effects.push("steering settled");
        return { status: "delivery_uncertain", error: refusal("steering_ended_on_close") };
      } },
      async close(input) {
        closeAttempts += 1;
        if (closeAttempts === 1) {
          effects.push("native close failed");
          throw new Error("The first close left the session live.");
        }
        await session.close(input);
        effects.push("native close succeeded");
        closed.resolve();
      },
    })),
  });
  const session = await open();
  let steering: Promise<unknown> | undefined;
  const run = observe(session.run("Throw while steering still belongs to this turn.", { async onEvent(event) {
    if (event.type !== "turn.started") return;
    assert.ok(session.steer);
    steering = observe(session.steer("Native work until close.")).result;
    await steeringEntered.promise;
    throw callbackError;
  } }));

  try {
    const outcome = await within(run.result, 500, "Run stalled after native close failed, behind steering that only a successful close can release.");
    assert.equal(outcome.status, "rejected");
    if (outcome.error instanceof AgentHostCleanupError) {
      await within(outcome.error.retryCleanup(), 500, "The run's cleanup owner did not dispatch close ahead of steering.");
    }
    await within(Promise.resolve(steering), 500, "Steering did not settle after the close succeeded.");
    assert.deepEqual(effects, ["steering dispatched", "native close failed", "native close succeeded", "steering settled"]);
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  } finally {
    await finishDisposal(host);
    await Promise.all([run.result, steering]);
  }
});
