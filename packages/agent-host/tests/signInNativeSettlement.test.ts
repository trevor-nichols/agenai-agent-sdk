// ------------------------------------------------------------------------------------------------
//                signInNativeSettlement.test.ts - Sign-in admission after uncertain native settlement
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput, createAgentAuthenticationState } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError, type AgentHost } from "../src/index.js";
import { observe, sessionId, setup, startTerminalLogin, testOptions, withAuthentication } from "./support/instrumentedProviders.js";

async function finishDisposal(host: AgentHost, outcome: Awaited<ReturnType<typeof observe<void>>["result"]>) {
  if (outcome.status === "fulfilled") return;
  assert.ok(outcome.error instanceof AgentHostCleanupError);
  await outcome.error.retryCleanup();
  await host.dispose();
}

test("a login reader that fails before terminal output keeps its live login fenced", testOptions, async () => {
  const failReader = Promise.withResolvers<void>();
  const readerFailed = Promise.withResolvers<void>();
  const effects: string[] = [];
  let nativeLive = false;
  const { fake, host, instanceId, open } = await setup({
    fake: { authentication: { flows: ["terminal"] } },
    modify: (instance) => withAuthentication({
      ...instance,
      async dispose() {
        effects.push(nativeLive ? "instance disposed with live login" : "instance disposed after login");
        await instance.dispose();
      },
    }, (auth) => ({
      ...auth,
      async *start({ attemptId }) {
        nativeLive = true;
        const occurredAt = new Date().toISOString();
        try {
          yield createAgentAuthenticationOutput({
            attemptId, status: "awaiting_user", occurredAt,
            interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true },
          });
          await failReader.promise;
        } finally {
          readerFailed.resolve();
          throw new Error("Login reader cleanup failed before confirming native exit.");
        }
      },
      cancel() {
        effects.push(nativeLive ? "cancel accepted" : "cancel confirmed");
        return { status: nativeLive ? "accepted" : "canceled" };
      },
    })),
  });
  let beforeSettlement;
  let disposal: ReturnType<typeof observe<void>> | undefined;
  let opening: ReturnType<typeof observe<Awaited<ReturnType<typeof open>>>> | undefined;
  try {
    await startTerminalLogin(host, instanceId);
    failReader.resolve();
    await readerFailed.promise;
    await setImmediate();
    opening = observe(open());
    await setImmediate();
    const created = fake.snapshot().createdSessionIds;
    disposal = observe(host.dispose());
    await setImmediate();
    beforeSettlement = { created, fulfilled: disposal.status() === "fulfilled", disposed: fake.snapshot().instanceDisposeCount };
  } finally {
    failReader.resolve();
    nativeLive = false;
    await finishDisposal(host, await (disposal ?? observe(host.dispose())).result);
    await opening?.result;
  }

  assert.deepEqual(beforeSettlement, { created: [], fulfilled: false, disposed: 0 },
    "A failed reader must still gate opening and instance disposal while the native login is live.");
  assert.equal(effects.at(-1), "instance disposed after login");
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
});

async function acceptedSignOutHost() {
  const accepted = Promise.withResolvers<void>();
  const effects: string[] = [];
  let signedIn = true;
  const fixture = await setup({
    fake: { authentication: { flows: ["terminal"] } },
    modify: (instance) => withAuthentication({
      ...instance,
      authenticationState: {
        read() {
          const checkedAt = new Date().toISOString();
          return createAgentAuthenticationState(signedIn
            ? { status: "authenticated", method: "harness_login", checkedAt }
            : { status: "unauthenticated", checkedAt });
        },
      },
      async dispose() {
        effects.push(signedIn ? "instance disposed before sign-out" : "instance disposed after sign-out");
        await instance.dispose();
      },
    }, (auth) => ({
      ...auth,
      signOut() {
        if (!signedIn) return { status: "completed" };
        accepted.resolve();
        return { status: "accepted" };
      },
    })),
  });
  const complete = () => { signedIn = false; };
  return { ...fixture, accepted, complete, effects };
}

test("an accepted sign-out keeps session admission and disposal fenced until native confirmation", testOptions, async () => {
  // Opening after completion and disposal before completion need distinct host lifetimes.
  const admission = await acceptedSignOutHost();
  const signingOut = observe(admission.host.signOut(admission.instanceId));
  let beforeConfirmation;
  try {
    await admission.accepted.promise;
    await setImmediate();
    const early = signingOut.status() === "fulfilled" ? await signingOut.result : undefined;
    const reportedSignedOut = early?.status === "fulfilled"
      && (early.value.account.status === "unauthenticated" || early.value.message === "Signed out.");
    const opening = observe(admission.open());
    await setImmediate();
    beforeConfirmation = { reportedSignedOut, created: admission.fake.snapshot().createdSessionIds };
    admission.complete();
    await signingOut.result;
    const confirmed = await admission.host.signOut(admission.instanceId);
    assert.equal(confirmed.account.status, "unauthenticated");
    const opened = await opening.result;
    if (opened.status === "rejected") assert.ok(opened.error instanceof AgentHostError);
    const session = opened.status === "fulfilled" ? opened.value : await admission.open();
    assert.equal(session.sessionId, sessionId);
    assert.deepEqual(admission.fake.snapshot().createdSessionIds, [sessionId]);
    await session.close();
  } finally {
    admission.complete();
    await finishDisposal(admission.host, await observe(admission.host.dispose()).result);
  }

  const shutdown = await acceptedSignOutHost();
  const signingOutDuringShutdown = observe(shutdown.host.signOut(shutdown.instanceId));
  let disposedBeforeConfirmation;
  let disposal: ReturnType<typeof observe<void>> | undefined;
  try {
    await shutdown.accepted.promise;
    disposal = observe(shutdown.host.dispose());
    await setImmediate();
    disposedBeforeConfirmation = { fulfilled: disposal.status() === "fulfilled", disposed: shutdown.fake.snapshot().instanceDisposeCount };
  } finally {
    shutdown.complete();
    await finishDisposal(shutdown.host, await (disposal ?? observe(shutdown.host.dispose())).result);
    await signingOutDuringShutdown.result;
  }

  assert.deepEqual({ beforeConfirmation, disposedBeforeConfirmation }, {
    beforeConfirmation: { reportedSignedOut: false, created: [] },
    disposedBeforeConfirmation: { fulfilled: false, disposed: 0 },
  }, "An accepted receipt must not publish settled sign-out, admit a session, or release the instance.");
  assert.deepEqual(shutdown.effects, ["instance disposed after sign-out"]);
  assert.equal(shutdown.fake.snapshot().instanceDisposeCount, 1);
});
