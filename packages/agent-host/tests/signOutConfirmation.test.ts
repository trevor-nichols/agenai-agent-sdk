// ------------------------------------------------------------------------------------------------
//                signOutConfirmation.test.ts - Non-definitive sign-out and shutdown confirmation
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { AgentHostCleanupError, AgentHostError } from "../src/index.js";
import { finishDisposal, observe, refusal, setup, testOptions, withAuthentication } from "./support/instrumentedProviders.js";

const terminalOptions = { authentication: { flows: ["terminal"] } } as const;

test("a failed sign-out confirmation retains the original accepted sign-out", testOptions, async () => {
  let nativeLive = false;
  let signOutAttempts = 0;
  let disposedWhileLive = false;
  const receipts: string[] = [];
  const { fake, host, instanceId, open } = await setup({
    fake: terminalOptions,
    modify: (instance) => withAuthentication({
      ...instance,
      async dispose() {
        disposedWhileLive = nativeLive;
        await instance.dispose();
      },
    }, (auth) => ({
      ...auth,
      signOut() {
        if (signOutAttempts++ === 0) {
          nativeLive = true;
          receipts.push("accepted");
          return { status: "accepted" };
        }
        if (nativeLive) {
          receipts.push("failed");
          return { status: "failed", error: refusal("native_sign_out_confirmation_failed") };
        }
        receipts.push("completed");
        return { status: "completed" };
      },
    })),
  });

  try {
    const started = await observe(host.signOut(instanceId)).result;
    assert.equal(started.status, "rejected");
    assert.ok(started.error instanceof AgentHostCleanupError);
    const confirmed = await observe(host.signOut(instanceId)).result;
    assert.equal(confirmed.status, "rejected");
    assert.ok(confirmed.error instanceof AgentHostError || confirmed.error instanceof AgentHostCleanupError);
    assert.deepEqual(receipts, ["accepted", "failed"]);

    const opening = observe(open());
    await setImmediate();
    const createdWhileLive = fake.snapshot().createdSessionIds;
    const disposal = observe(host.dispose());
    await setImmediate();
    const beforeSettlement = {
      createdWhileLive,
      disposed: fake.snapshot().instanceDisposeCount,
      fulfilled: disposal.status() === "fulfilled",
    };
    nativeLive = false;
    await finishDisposal(host, disposal.result);
    await opening.result;

    assert.deepEqual(beforeSettlement, { createdWhileLive: [], disposed: 0, fulfilled: false },
      "A failed confirmation must keep the accepted native sign-out fenced.");
    assert.equal(receipts.at(-1), "completed");
    assert.equal(disposedWhileLive, false);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    nativeLive = false;
    await finishDisposal(host);
  }
});

test("disposal joins an in-flight sign-out confirmation without aborting its signal", testOptions, async () => {
  const confirming = Promise.withResolvers<void>();
  const effects: string[] = [];
  let started = false;
  let completed = false;
  let fixtureCleanup = false;
  const { fake, host, instanceId } = await setup({
    fake: terminalOptions,
    modify: (instance) => withAuthentication({
      ...instance,
      async dispose() {
        effects.push("instance disposed");
        await instance.dispose();
      },
    }, (auth) => ({
      ...auth,
      async signOut({ signal } = {}) {
        if (!started) {
          started = true;
          effects.push("sign-out accepted");
          return { status: "accepted" };
        }
        if (completed || fixtureCleanup) return { status: "completed" };

        assert.ok(signal);
        effects.push("confirmation entered");
        confirming.resolve();
        await setImmediate();
        if (signal.aborted) {
          effects.push("confirmation aborted");
          throw signal.reason;
        }
        completed = true;
        effects.push("confirmation completed");
        return { status: "completed" };
      },
    })),
  });

  try {
    const accepted = await observe(host.signOut(instanceId)).result;
    assert.equal(accepted.status, "rejected");
    assert.ok(accepted.error instanceof AgentHostCleanupError);
    const confirmation = observe(host.signOut(instanceId));
    await confirming.promise;
    const disposal = observe(host.dispose());
    const [, disposed] = await Promise.all([confirmation.result, disposal.result]);
    assert.deepEqual([...effects], ["sign-out accepted", "confirmation entered", "confirmation completed", "instance disposed"],
      "Disposal aborted the provider's sign-out confirmation instead of joining it.");
    assert.deepEqual(disposed, { status: "fulfilled", value: undefined });
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    fixtureCleanup = true;
    await finishDisposal(host);
  }
});
