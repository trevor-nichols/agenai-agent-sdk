// ------------------------------------------------------------------------------------------------
//                signOutResumeRollback.test.ts - Sign-out joins a failed resume's owner restoration
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createInMemoryAgentSessionStore, type AgentSessionStore } from "../src/index.js";
import { finishDisposal, observe, sessionId, setup, testOptions, withAuthentication, within } from "./support/instrumentedProviders.js";

const terminal = { authentication: { flows: ["terminal"] } } as const;

test("sign-out waits for a failed resume to return the record to its original owner", testOptions, async () => {
  const memory = createInMemoryAgentSessionStore();
  const first = await setup({ fake: terminal, host: { store: memory } });
  try {
    assert.equal((await first.open()).sessionId, sessionId);
  } finally {
    await finishDisposal(first.host);
  }
  assert.equal(first.fake.snapshot().closeCounts[sessionId], 1);
  assert.equal(first.fake.snapshot().instanceDisposeCount, 1);
  const original = await memory.load(sessionId);
  assert.ok(original);

  const resumeEntered = Promise.withResolvers<void>();
  const rejectResume = Promise.withResolvers<void>();
  const signOutEntered = Promise.withResolvers<void>();
  const confirmSignOut = Promise.withResolvers<void>();
  const signOutReturned = Promise.withResolvers<void>();
  const saveEntered = Promise.withResolvers<string>();
  const releaseSave = Promise.withResolvers<void>();
  const store: AgentSessionStore = { ...memory, async save(record, expectedOwner) {
    if (record.sessionId === sessionId && record.owner === original.owner && expectedOwner !== null) {
      saveEntered.resolve(expectedOwner);
      await releaseSave.promise;
    }
    await memory.save(record, expectedOwner);
  } };

  let resumeAttempts = 0;
  const { fake, host, instanceId } = await setup({
    fake: terminal, host: { store },
    modify(instance) {
      const { adapter } = instance;
      const { resumption } = adapter;
      assert.equal(resumption.kind, "supported");
      return withAuthentication({ ...instance, adapter: { ...adapter, resumption: { ...resumption, async resumeSession() {
        resumeAttempts += 1;
        resumeEntered.resolve();
        await rejectResume.promise;
        throw new Error("Native resume was refused without allocating a session.");
      } } } }, (auth) => ({ ...auth, async signOut() {
        signOutEntered.resolve();
        await confirmSignOut.promise;
        signOutReturned.resolve();
        return { status: "completed" };
      } }));
    },
  });
  const resume = observe(host.resumeSession(sessionId));
  let signingOut: Promise<unknown> | undefined;

  try {
    await within(resumeEntered.promise, 500, "The second host did not enter native resume.");
    const temporary = await memory.load(sessionId);
    assert.ok(temporary);
    assert.notEqual(temporary.owner, original.owner);

    const signOut = observe(host.signOut(instanceId));
    signingOut = signOut.result;
    await within(signOutEntered.promise, 500, "Sign-out did not reach the provider beside resume.");
    confirmSignOut.resolve();
    await within(signOutReturned.promise, 500, "The provider did not return its completed sign-out receipt.");
    rejectResume.resolve();

    const expectedOwner = await within(saveEntered.promise, 500, "The failed resume did not start restoring the record.");
    assert.equal(expectedOwner, temporary.owner);
    await setImmediate();
    const duringRestore = {
      resume: resume.status(), signOut: signOut.status(), storedOwner: (await memory.load(sessionId))?.owner,
    };
    releaseSave.resolve();
    const [resumed, signedOut] = await within(Promise.all([resume.result, signOut.result]), 500,
      "Resume and sign-out did not settle after restoring the original owner.");
    assert.equal(resumed.status, "rejected");
    assert.equal(signedOut.status, "fulfilled");
    assert.equal(resumeAttempts, 1);
    assert.deepEqual(fake.snapshot().createdSessionIds, []);
    assert.deepEqual(fake.snapshot().resumedSessionIds, []);
    assert.deepEqual(await memory.load(sessionId), original);
    assert.deepEqual(duringRestore, { resume: "pending", signOut: "pending", storedOwner: temporary.owner },
      "Sign-out settled while resume was still restoring the owner and the temporary owner was still stored.");
  } finally {
    confirmSignOut.resolve();
    rejectResume.resolve();
    releaseSave.resolve();
    await finishDisposal(host);
    await Promise.all([resume.result, signingOut]);
  }
});
