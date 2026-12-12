// ------------------------------------------------------------------------------------------------
//                authenticationTransitionAccounts.test.ts - Account publication follows confirmed login transitions
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput, createAgentAuthenticationState } from "@agen-ai/agent-runtime";

import { createInMemoryAgentSessionStore, type AgentHost, type AgentHostAuthenticationPhase } from "../src/index.js";
import { finishDisposal, observe, setup, startTerminalLogin, testOptions, withAuthentication, within } from "./support/instrumentedProviders.js";

const terminal = { authentication: { flows: ["terminal"] } } as const;
const accountLabel = "native-account@example.test";

function account(signedIn: boolean) {
  const checkedAt = new Date().toISOString();
  return createAgentAuthenticationState(signedIn
    ? { status: "authenticated", accountLabel, method: "harness_login", checkedAt }
    : { status: "unauthenticated", checkedAt });
}

function prompt(attemptId: string) {
  return createAgentAuthenticationOutput({
    attemptId, occurredAt: new Date().toISOString(), status: "awaiting_user",
    interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true },
  });
}

async function currentState(host: AgentHost, instanceId: string) {
  const watcher = host.watchAuthentication(instanceId)[Symbol.asyncIterator]();
  try {
    const state = await watcher.next();
    assert.equal(state.done, false);
    return state.value;
  } finally {
    await watcher.return?.();
  }
}

test("a completed login beside a completed cancel is published as successful sign-in", testOptions, async () => {
  const complete = Promise.withResolvers<void>();
  const stopWatch = new AbortController();
  const phases: AgentHostAuthenticationPhase[] = [];
  const cancels: string[] = [];
  let signedIn = false;
  const { host, instanceId } = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication({ ...instance, authenticationState: { read: () => account(signedIn) } }, (auth) => ({
      ...auth,
      async *start({ attemptId }) {
        yield prompt(attemptId);
        await complete.promise;
        yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt: new Date().toISOString() });
      },
      cancel({ attemptId }) {
        cancels.push(attemptId);
        signedIn = true;
        complete.resolve();
        return { status: "completed" };
      },
    })),
  });
  const watch = observe((async () => {
    for await (const state of host.watchAuthentication(instanceId, stopWatch.signal)) phases.push(state.phase);
  })());

  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The terminal login did not start.");
    const ended = await within(host.cancelAuthentication(instanceId, flowId), 500, "The completed cancel did not settle.");
    const fresh = await within(host.getAuthentication(instanceId), 500, "The post-login account read did not settle.");
    stopWatch.abort();
    assert.equal((await watch.result).status, "fulfilled");
    assert.deepEqual(cancels, [flowId]);
    assert.deepEqual({ phase: ended.phase, account: ended.account.status, freshPhase: fresh.phase, freshAccount: fresh.account.status,
      publishedCanceled: phases.includes("canceled") },
    { phase: "succeeded", account: "authenticated", freshPhase: "succeeded", freshAccount: "authenticated", publishedCanceled: false },
    "When sign-in wins the cancel race, the host must publish its authenticated outcome without reporting canceled.");
    assert.equal(fresh.account.accountLabel, accountLabel);
  } finally {
    stopWatch.abort();
    complete.resolve();
    await watch.result;
    await finishDisposal(host);
  }
});

test("sign-out clears the cached identity before its held refresh finishes", testOptions, async () => {
  const oldReadEntered = Promise.withResolvers<void>();
  const releaseOldRead = Promise.withResolvers<void>();
  const refreshEntered = Promise.withResolvers<void>();
  const releaseRefresh = Promise.withResolvers<void>();
  const effects: string[] = [];
  let reads = 0;
  let signedIn = true;
  const { host, instanceId } = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication({ ...instance, authenticationState: { async read() {
      reads += 1;
      const snapshot = account(signedIn);
      if (reads === 2) {
        oldReadEntered.resolve();
        await releaseOldRead.promise;
        effects.push("old account returned");
      } else if (!signedIn && reads === 3) {
        refreshEntered.resolve();
        await releaseRefresh.promise;
        effects.push("sign-out refresh returned");
      }
      return snapshot;
    } } }, (auth) => ({
      ...auth,
      signOut() {
        signedIn = false;
        effects.push("native sign-out confirmed");
        return { status: "completed" };
      },
    })),
  });

  try {
    assert.equal((await host.getAuthentication(instanceId)).account.accountLabel, accountLabel);
    const stale = observe(host.getAuthentication(instanceId));
    await within(oldReadEntered.promise, 500, "The overlapping read did not capture the previous account.");
    const signOut = observe(host.signOut(instanceId));
    await within(refreshEntered.promise, 500, "The post-sign-out refresh did not enter the provider.");
    releaseOldRead.resolve();
    const read = await within(stale.result, 500, "The old read waited for the post-sign-out refresh.");
    assert.equal(read.status, "fulfilled");
    assert.equal(signOut.status(), "pending");
    const duringRefresh = read.value.account;
    releaseRefresh.resolve();
    const signedOut = await within(signOut.result, 500, "Sign-out did not finish its account refresh.");
    assert.equal(signedOut.status, "fulfilled");
    assert.equal(signedOut.value.account.status, "unauthenticated");
    assert.deepEqual(effects, ["native sign-out confirmed", "old account returned", "sign-out refresh returned"]);
    assert.deepEqual({ status: duringRefresh.status, label: duringRefresh.accountLabel }, { status: "unknown", label: undefined },
      "A read released between sign-out confirmation and refresh still returned the old identity.");
  } finally {
    releaseOldRead.resolve();
    releaseRefresh.resolve();
    await finishDisposal(host);
  }
});

test("a failed verification read after completed sign-in publishes an unknown account", testOptions, async () => {
  const complete = Promise.withResolvers<void>();
  const verificationFailed = Promise.withResolvers<void>();
  let signedIn = false;
  const { host, instanceId } = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication({ ...instance, authenticationState: { read() {
      if (!signedIn) return account(false);
      verificationFailed.resolve();
      throw new Error("Account verification is unavailable.");
    } } }, (auth) => ({
      ...auth,
      async *start({ attemptId }) {
        yield prompt(attemptId);
        await complete.promise;
        signedIn = true;
        yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt: new Date().toISOString() });
      },
      cancel() {
        complete.resolve();
        return { status: "completed" };
      },
    })),
  });

  try {
    assert.equal((await host.getAuthentication(instanceId)).account.status, "unauthenticated");
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The terminal login did not start.");
    complete.resolve();
    await within(verificationFailed.promise, 500, "The provider did not attempt verification after completed sign-in.");
    await setImmediate();
    const state = await currentState(host, instanceId);
    assert.equal(state.flowId, flowId);
    assert.notEqual(state.phase, "verifying");
    assert.equal(state.account.status, "unknown", "Failed verification left the account cached as unauthenticated.");
  } finally {
    complete.resolve();
    await finishDisposal(host);
  }
});
