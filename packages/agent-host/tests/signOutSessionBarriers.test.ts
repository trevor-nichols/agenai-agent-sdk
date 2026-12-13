// ------------------------------------------------------------------------------------------------
//                signOutSessionBarriers.test.ts - Sign-out beside parked resumes and opening rollback
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { finishDisposal, observe, sessionId, setup, testOptions, withAuthentication, within } from "./support/instrumentedProviders.js";

const terminal = { authentication: { flows: ["terminal"] } } as const;

test("a parked session cannot start a turn after its held resume crosses an accepted sign-out", testOptions, async (t) => {
  const idleTtlMs = 1_000;
  const parked = Promise.withResolvers<void>();
  const resumeEntered = Promise.withResolvers<void>();
  const releaseResume = Promise.withResolvers<void>();
  const resumeReturned = Promise.withResolvers<void>();
  const signOutAccepted = Promise.withResolvers<void>();
  const memory = createInMemoryAgentSessionStore();
  let nativeStarts = 0;
  let publicStarts = 0;
  let signOutCalls = 0;
  const { fake, host, instanceId, open } = await setup({
    fake: terminal, host: { store: memory, limits: { idleTtlMs } },
    modify(instance) {
      const { adapter } = instance;
      const { resumption } = adapter;
      assert.equal(resumption.kind, "supported");
      return withAuthentication({ ...instance, adapter: { ...adapter,
        async createSession(input) {
          const native = await adapter.createSession(input);
          return { ...native, async close(close) {
            await native.close(close);
            if (close.reason === "idle") parked.resolve();
          } };
        },
        resumption: { ...resumption, async resumeSession(input) {
          const native = await resumption.resumeSession(input);
          resumeEntered.resolve();
          await releaseResume.promise;
          resumeReturned.resolve();
          return { ...native, startTurn(turn) {
            nativeStarts += 1;
            return native.startTurn(turn);
          } };
        } },
      } }, (auth) => ({ ...auth, signOut() {
        signOutCalls += 1;
        if (signOutCalls > 1) return { status: "completed" };
        signOutAccepted.resolve();
        return { status: "accepted" };
      } }));
    },
  });
  let running: Promise<unknown> | undefined;
  let signingOut: Promise<unknown> | undefined;

  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const session = await open();
    t.mock.timers.tick(idleTtlMs);
    await parked.promise;
    await setImmediate();
    t.mock.timers.reset();
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    assert.equal((await memory.load(sessionId))?.sessionId, sessionId);

    const run = observe(session.run("Try to run after the held resume.", { onEvent(event) {
      if (event.type === "turn.started") publicStarts += 1;
    } }));
    running = run.result;
    await within(resumeEntered.promise, 500, "The parked handle did not enter native resume.");
    const signOut = observe(host.signOut(instanceId));
    signingOut = signOut.result;
    await within(signOutAccepted.promise, 500, "The provider did not accept sign-out beside native resume.");
    await setImmediate();
    releaseResume.resolve();
    await within(resumeReturned.promise, 500, "The held native resume did not return.");
    await setImmediate();

    assert.equal(signOutCalls, 1);
    assert.equal((await memory.load(sessionId))?.sessionId, sessionId);
    assert.deepEqual({ nativeStarts, publicStarts }, { nativeStarts: 0, publicStarts: 0 },
      "The resumed session started a turn while sign-out was unsettled.");
    assert.notEqual(run.status(), "fulfilled");
  } finally {
    t.mock.timers.reset();
    releaseResume.resolve();
    await finishDisposal(host);
    await Promise.all([running, signingOut]);
  }
});

test("sign-out waits for an admitted opening's rollback to delete its record", testOptions, async () => {
  const openingEntered = Promise.withResolvers<void>();
  const releaseOpening = Promise.withResolvers<void>();
  const deleteEntered = Promise.withResolvers<{ id: string; owner: string }>();
  const releaseDelete = Promise.withResolvers<void>();
  const signOutAccepted = Promise.withResolvers<void>();
  const memory = createInMemoryAgentSessionStore();
  const store: AgentSessionStore = { ...memory, async delete(id, owner) {
    deleteEntered.resolve({ id, owner });
    await releaseDelete.promise;
    await memory.delete(id, owner);
  } };
  let signOutCalls = 0;
  const { fake, host, instanceId, open } = await setup({
    fake: terminal, host: { store },
    modify(instance) {
      const { adapter } = instance;
      return withAuthentication({ ...instance, adapter: { ...adapter, async createSession(input) {
        const session = await adapter.createSession(input);
        openingEntered.resolve();
        await releaseOpening.promise;
        return session;
      } } }, (auth) => ({ ...auth, signOut() {
        signOutCalls += 1;
        if (signOutCalls > 1) return { status: "completed" };
        signOutAccepted.resolve();
        return { status: "accepted" };
      } }));
    },
  });
  const opening = observe(open());
  let signingOut: Promise<unknown> | undefined;

  try {
    await within(openingEntered.promise, 500, "The opening did not enter the native provider.");
    const signOut = observe(host.signOut(instanceId));
    signingOut = signOut.result;
    await within(signOutAccepted.promise, 500, "The provider did not accept sign-out beside opening.");
    releaseOpening.resolve();
    const deleting = await within(deleteEntered.promise, 500, "The opening's rollback did not reach the conditional delete.");
    await setImmediate();
    const beforeDelete = signOut.status();
    const recorded = await memory.load(sessionId);
    assert.ok(recorded);
    assert.deepEqual(deleting, { id: sessionId, owner: recorded.owner });
    assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    releaseDelete.resolve();
    const [opened] = await within(Promise.all([opening.result, signOut.result]), 500,
      "Sign-out and opening rollback did not settle after the delete.");
    assert.equal(opened.status, "rejected");
    assert.equal(await memory.load(sessionId), null);
    assert.equal(beforeDelete, "pending", `Sign-out ${beforeDelete} before the rollback's conditional delete finished.`);
  } finally {
    releaseOpening.resolve();
    releaseDelete.resolve();
    await finishDisposal(host);
    await Promise.all([opening.result, signingOut]);
  }
});
