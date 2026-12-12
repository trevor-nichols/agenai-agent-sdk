// ------------------------------------------------------------------------------------------------
//                openingDisposal.test.ts - Shutdown and sign-in ownership of in-flight openings
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput, createAgentProviderSessionCleanupError } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError, createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { cwd, observe, sessionId, setup, testOptions, withAuthentication, withSession } from "./support/instrumentedProviders.js";

test("disposal closes every native session while an acknowledged opening is being installed", testOptions, async () => {
  const failures: Array<{ yields: number; fulfilledWhileLive: boolean; nativeEffects: string[] }> = [];
  for (let yields = 0; yields <= 8; yields += 1) {
    const entered = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    const memory = createInMemoryAgentSessionStore();
    const store: AgentSessionStore = {
      ...memory,
      async save(record, expectedOwner) {
        await memory.save(record, expectedOwner);
        entered.resolve();
        await releaseSave.promise;
      },
      delete: (id, owner) => memory.delete(id, owner),
    };
    const effects: string[] = [];
    const { fake, host, open } = await setup({
      host: { store },
      modify: (instance) => withSession({
        ...instance,
        async dispose() {
          effects.push("instance disposed");
          await instance.dispose();
        },
      }, (session) => {
        effects.push("native session opened");
        return {
          ...session,
          async close(input) {
            await releaseClose.promise;
            await session.close(input);
            effects.push("native session closed");
          },
        };
      }),
    });
    const opening = observe(open());
    try {
      await entered.promise;
      await setImmediate();
      assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
      assert.deepEqual(effects, ["native session opened"]);
      releaseSave.resolve();
      for (let turn = 0; turn < yields; turn += 1) await Promise.resolve();
      const disposal = observe(host.dispose());
      await setImmediate();
      const fulfilledWhileLive = disposal.status() === "fulfilled" && fake.snapshot().closeCounts[sessionId] !== 1;
      releaseClose.resolve();
      assert.deepEqual(await disposal.result, { status: "fulfilled", value: undefined });
      if (fulfilledWhileLive || effects.join(",") !== "native session opened,native session closed,instance disposed") {
        failures.push({ yields, fulfilledWhileLive, nativeEffects: [...effects] });
      }
    } finally {
      releaseSave.resolve();
      releaseClose.resolve();
      const outcome = await opening.result;
      if (outcome.status === "fulfilled" && (fake.snapshot().closeCounts[sessionId] ?? 0) === 0) await outcome.value.close();
      await host.dispose();
    }
  }
  assert.deepEqual(failures, [], "Disposal fulfilled before closing a session the host had opened.");
});

const heldId = "opening-disposal:held";

async function failingOpeningHost() {
  const failingEntered = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  const heldEntered = Promise.withResolvers<void>();
  const releaseHeld = Promise.withResolvers<void>();
  const startedLogins: string[] = [];
  const fixture = await setup({
    fake: { authentication: { flows: ["terminal"] } },
    modify(instance) {
      const withLogin = withAuthentication(instance, (auth) => ({
        ...auth,
        async *start({ attemptId }) {
          startedLogins.push(attemptId);
          yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt: new Date().toISOString() });
        },
      }));
      const { adapter } = withLogin;
      return { ...withLogin, adapter: { ...adapter, async createSession(input) {
        const session = await adapter.createSession(input);
        if (input.sessionId === heldId) {
          heldEntered.resolve();
          await releaseHeld.promise;
          return session;
        }
        failingEntered.resolve();
        await fail.promise;
        throw createAgentProviderSessionCleanupError({
          openingInput: input,
          providerKey: instance.capabilities.providerKey,
          errors: [new Error("Native setup failed after opening the session.")],
          retryCleanup: async () => { await session.close({ reason: "error" }); },
        });
      } } };
    },
  });
  return { ...fixture, failingEntered, fail, heldEntered, releaseHeld, startedLogins };
}

test("a failed opening fences sign-in and reports cleanup before a sibling opening settles", testOptions, async () => {
  // Check login admission on an active host so the disposal gate cannot mask it.
  const admission = await failingOpeningHost();
  const failed = observe(admission.open());
  let startedWhileNativeLive: string[] = [];
  let loginFulfilledWhileNativeLive = false;
  try {
    await admission.failingEntered.promise;
    admission.fail.resolve();
    const opening = await failed.result;
    assert.equal(opening.status, "rejected");
    assert.ok(opening.error instanceof AgentHostCleanupError);
    assert.equal(admission.fake.snapshot().closeCounts[sessionId], undefined);
    const login = observe(admission.host.startAuthentication(admission.instanceId, { flow: "terminal" }));
    await setImmediate();
    startedWhileNativeLive = [...admission.startedLogins];
    loginFulfilledWhileNativeLive = login.status() === "fulfilled";
    await opening.error.retryCleanup();
    const eventual = await login.result;
    if (eventual.status === "rejected") assert.ok(eventual.error instanceof AgentHostError);
  } finally {
    admission.fail.resolve();
    await admission.host.dispose();
  }

  const shutdown = await failingOpeningHost();
  const first = observe(shutdown.open());
  const second = observe(shutdown.host.openSession({ instanceId: shutdown.instanceId, cwd, sessionId: heldId }));
  let disposalWhileHeld: string | undefined;
  let firstDisposal: Awaited<ReturnType<typeof observe<void>>["result"]> | undefined;
  try {
    await Promise.all([shutdown.failingEntered.promise, shutdown.heldEntered.promise]);
    const disposal = observe(shutdown.host.dispose());
    shutdown.fail.resolve();
    const opening = await first.result;
    assert.equal(opening.status, "rejected");
    assert.ok(opening.error instanceof AgentHostCleanupError);
    await setImmediate();
    disposalWhileHeld = disposal.status();
    shutdown.releaseHeld.resolve();
    firstDisposal = await disposal.result;
    assert.equal((await second.result).status, "rejected");
  } finally {
    shutdown.fail.resolve();
    shutdown.releaseHeld.resolve();
    await shutdown.host.dispose();
  }

  const native = shutdown.fake.snapshot();
  assert.deepEqual([...native.createdSessionIds].sort(), [heldId, sessionId].sort());
  assert.deepEqual(native.closeCounts, { [sessionId]: 1, [heldId]: 1 });
  assert.equal(native.instanceDisposeCount, 1);
  assert.deepEqual({ disposalWhileHeld, startedWhileNativeLive, loginFulfilledWhileNativeLive },
    { disposalWhileHeld: "rejected", startedWhileNativeLive: [], loginFulfilledWhileNativeLive: false },
    "Disposal must report the opening cleanup while the sibling is held, and failed-opening ownership must fence login.");
  assert.equal(firstDisposal?.status, "rejected");
  assert.ok(firstDisposal.error instanceof AgentHostCleanupError);
  await firstDisposal.error.retryCleanup();
});
