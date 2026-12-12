// ------------------------------------------------------------------------------------------------
//                openingSignOutAdmission.test.ts - An unfinished sign-out blocks session installation
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createInMemoryAgentSessionStore } from "../src/index.js";
import { finishDisposal, observe, sessionId, setup, testOptions, withAuthentication, within } from "./support/instrumentedProviders.js";

test("an admitted opening cannot install while native sign-out remains unsettled", testOptions, async () => {
  const openingEntered = Promise.withResolvers<void>();
  const releaseOpening = Promise.withResolvers<void>();
  const nativeOpeningReturned = Promise.withResolvers<void>();
  const signOutAccepted = Promise.withResolvers<void>();
  const effects: string[] = [];
  let signOutCalls = 0;
  const { fake, host, instanceId, open } = await setup({
    fake: { authentication: { flows: ["terminal"] } }, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => {
      const { adapter } = instance;
      return withAuthentication({ ...instance, adapter: { ...adapter, async createSession(input) {
        const session = await adapter.createSession(input);
        effects.push("native session opened");
        openingEntered.resolve();
        await releaseOpening.promise;
        effects.push("native open returned");
        nativeOpeningReturned.resolve();
        return session;
      } } }, (auth) => ({ ...auth, signOut() {
        signOutCalls += 1;
        if (signOutCalls === 1) {
          effects.push("native sign-out accepted");
          signOutAccepted.resolve();
          return { status: "accepted" };
        }
        return { status: "completed" };
      } }));
    },
  });
  const opening = observe(open());
  let signOut: Promise<unknown> | undefined;
  let resumption: Promise<unknown> | undefined;

  try {
    await within(openingEntered.promise, 500, "The native session did not open and hold its receipt.");
    const signingOut = observe(host.signOut(instanceId));
    signOut = signingOut.result;
    await within(signOutAccepted.promise, 500, "Sign-out did not reach the provider beside the opening.");
    await setImmediate();
    releaseOpening.resolve();
    await within(nativeOpeningReturned.promise, 500, "The native opening did not return.");
    await setImmediate();
    const resuming = observe(host.resumeSession(sessionId));
    resumption = resuming.result;
    await setImmediate();
    assert.deepEqual(effects, ["native session opened", "native sign-out accepted", "native open returned"]);
    assert.equal(signOutCalls, 1);
    assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
    assert.notEqual(opening.status(), "fulfilled", `Opening installed a handle while same-id resume was ${resuming.status()} and sign-out was unsettled.`);
    assert.notEqual(resuming.status(), "fulfilled");
  } finally {
    releaseOpening.resolve();
    await finishDisposal(host);
    await Promise.all([opening.result, signOut, resumption]);
  }
});
