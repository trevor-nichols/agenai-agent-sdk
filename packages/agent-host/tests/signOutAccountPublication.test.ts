// ------------------------------------------------------------------------------------------------
//                signOutAccountPublication.test.ts - Confirmed sign-out supersedes account snapshots
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createAgentAuthenticationState } from "@agen-ai/agent-runtime";

import type { AgentHostAuthenticationState } from "../src/index.js";
import { finishDisposal, observe, setup, testOptions, withAuthentication, within } from "./support/instrumentedProviders.js";

const accountLabel = "previous-account@example.test";

async function signOutFixture(failRefresh: boolean) {
  const signOutEntered = Promise.withResolvers<void>();
  const finishSignOut = Promise.withResolvers<void>();
  const oldReadHeld = Promise.withResolvers<void>();
  const releaseOldRead = Promise.withResolvers<void>();
  const effects: string[] = [];
  let nativeState: "authenticated" | "signing out" | "unauthenticated" = "authenticated";
  const fixture = await setup({
    fake: { authentication: { flows: ["terminal"] } },
    modify: (instance) => withAuthentication({
      ...instance,
      authenticationState: { async read() {
        const checkedAt = new Date().toISOString();
        if (nativeState === "unauthenticated") {
          effects.push("refreshed after sign-out");
          if (failRefresh) throw new Error("The harness account read failed.");
          return createAgentAuthenticationState({ status: "unauthenticated", checkedAt });
        }
        const snapshot = createAgentAuthenticationState({ status: "authenticated", method: "harness_login", accountLabel, checkedAt });
        if (nativeState === "signing out") {
          oldReadHeld.resolve();
          await releaseOldRead.promise;
          effects.push("returned old snapshot");
        }
        return snapshot;
      } },
    }, (auth) => ({
      ...auth,
      async signOut() {
        nativeState = "signing out";
        signOutEntered.resolve();
        await finishSignOut.promise;
        nativeState = "unauthenticated";
        effects.push("native sign-out completed");
        return { status: "completed" };
      },
    })),
  });
  return { ...fixture, signOutEntered, finishSignOut, oldReadHeld, releaseOldRead, effects };
}

test("a read begun during sign-out cannot republish its old account after sign-out finishes", testOptions, async () => {
  const { host, instanceId, signOutEntered, finishSignOut, oldReadHeld, releaseOldRead, effects } = await signOutFixture(false);
  const stopWatch = new AbortController();
  const watched: AgentHostAuthenticationState["account"]["status"][] = [];
  const published = Promise.withResolvers<void>();
  const watch = observe((async () => {
    for await (const { account } of host.watchAuthentication(instanceId, stopWatch.signal)) {
      watched.push(account.status);
      if (account.status === "unauthenticated") published.resolve();
    }
  })());
  let signOut: Promise<unknown> | undefined;
  let oldRead: Promise<unknown> | undefined;

  try {
    const initial = await host.getAuthentication(instanceId);
    assert.equal(initial.account.status, "authenticated");
    assert.equal(initial.account.accountLabel, accountLabel);
    const signingOut = observe(host.signOut(instanceId));
    signOut = signingOut.result;
    await within(signOutEntered.promise, 500, "The provider did not enter sign-out.");
    const held = observe(host.getAuthentication(instanceId));
    oldRead = held.result;
    await within(oldReadHeld.promise, 500, "The provider did not capture the old account during sign-out.");
    finishSignOut.resolve();
    const outcome = await within(signingOut.result, 500, "Sign-out waited for the overlapping account read.");
    assert.equal(outcome.status, "fulfilled");
    assert.equal(outcome.value.account.status, "unauthenticated");
    await within(published.promise, 500, "The watcher did not receive the signed-out state.");
    releaseOldRead.resolve();
    await within(held.result, 500, "The held account read did not settle.");
    stopWatch.abort();
    assert.equal((await watch.result).status, "fulfilled");
    const after = host.watchAuthentication(instanceId)[Symbol.asyncIterator]();
    try {
      const current = await after.next();
      assert.equal(current.done, false);
      const laterStates = watched.slice(watched.indexOf("unauthenticated") + 1);
      assert.deepEqual({ last: current.value.account.status, unexpected: laterStates.filter((status) => status !== "unauthenticated") },
        { last: "unauthenticated", unexpected: [] }, "The completed sign-out was overwritten by a stale signed-in snapshot.");
    } finally {
      await after.return?.();
    }
    assert.deepEqual(effects, ["native sign-out completed", "refreshed after sign-out", "returned old snapshot"]);
  } finally {
    finishSignOut.resolve();
    releaseOldRead.resolve();
    stopWatch.abort();
    await Promise.all([watch.result, signOut, oldRead]);
    await finishDisposal(host);
  }
});

test("a failed account refresh after native sign-out publishes unknown instead of the old identity", testOptions, async () => {
  const { host, instanceId, finishSignOut, effects } = await signOutFixture(true);
  try {
    const initial = await host.getAuthentication(instanceId);
    assert.equal(initial.account.status, "authenticated");
    assert.equal(initial.account.accountLabel, accountLabel);
    const signingOut = observe(host.signOut(instanceId));
    finishSignOut.resolve();
    await within(signingOut.result, 500, "Sign-out did not settle after the refresh failed.");
    const watcher = host.watchAuthentication(instanceId)[Symbol.asyncIterator]();
    try {
      const next = await watcher.next();
      assert.equal(next.done, false);
      assert.deepEqual({ status: next.value.account.status, hasAccountLabel: "accountLabel" in next.value.account },
        { status: "unknown", hasAccountLabel: false }, "A failed refresh must not retain an identity the provider signed out.");
    } finally {
      await watcher.return?.();
    }
    assert.deepEqual(effects, ["native sign-out completed", "refreshed after sign-out"]);
  } finally {
    finishSignOut.resolve();
    await finishDisposal(host);
  }
});
