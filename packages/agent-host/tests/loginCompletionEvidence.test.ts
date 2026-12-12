// ------------------------------------------------------------------------------------------------
//                loginCompletionEvidence.test.ts - Native progress on login receipts and reader recovery
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput, createAgentAuthenticationState } from "@agen-ai/agent-runtime";

import { AgentHostError, createInMemoryAgentSessionStore, type AgentHost, type AgentHostAuthenticationState } from "../src/index.js";
import { finishDisposal, observe, refusal, setup, startTerminalLogin, testOptions, waitForNativeAbort, withAuthentication, within } from "./support/instrumentedProviders.js";

const terminal = { authentication: { flows: ["terminal"] } } as const;
const initialPrompt = "Enter code";
const accountLabel = "native-success@example.test";

function prompt(attemptId: string, output = initialPrompt, outputOffset = 0, acceptsInput = true) {
  return createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt: new Date().toISOString(),
    interaction: { kind: "terminal", output, outputOffset, acceptsInput } });
}

function completed(attemptId: string) {
  return createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt: new Date().toISOString() });
}

function account(signedIn: boolean) {
  const checkedAt = new Date().toISOString();
  return createAgentAuthenticationState(signedIn ? { status: "authenticated", method: "harness_login", accountLabel, checkedAt }
    : { status: "unauthenticated", checkedAt });
}

function watch(host: AgentHost, instanceId: string, onState?: (state: AgentHostAuthenticationState) => void) {
  const stop = new AbortController();
  const states: AgentHostAuthenticationState[] = [];
  const done = observe((async () => {
    for await (const state of host.watchAuthentication(instanceId, stop.signal)) {
      states.push(state);
      onState?.(state);
    }
  })());
  return { states, async stop() {
    stop.abort();
    assert.equal((await done.result).status, "fulfilled");
  } };
}

test("a refused cancel can still carry proof that the attempt signed in", testOptions, async () => {
  const readerEnded = Promise.withResolvers<void>();
  const rescue = new AbortController();
  const cancels: string[] = [];
  let signedIn = false;
  const { host, instanceId } = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication({ ...instance, authenticationState: { read: () => account(signedIn) } }, (auth) => ({ ...auth,
      async *start({ attemptId, signal }) {
        assert.ok(signal);
        yield prompt(attemptId);
        await waitForNativeAbort(signal, rescue.signal);
        readerEnded.resolve();
      },
      cancel({ attemptId }) {
        cancels.push(attemptId);
        if (!signedIn) return { status: "canceled" };
        if (cancels.length === 1) return { status: "failed", error: refusal("login_already_completed"), outputs: [completed(attemptId)] };
        return { status: "completed" };
      },
    })),
  });
  const watcher = watch(host, instanceId);

  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The terminal login did not reach its prompt.");
    signedIn = true;
    const refused = await within(observe(host.cancelAuthentication(instanceId, flowId)).result, 500, "The refused cancel did not settle.");
    assert.equal(refused.status, "rejected");
    assert.ok(refused.error instanceof AgentHostError);
    assert.equal(refused.error.failure?.code, "login_already_completed");
    await within(readerEnded.promise, 500, "The reader did not end on the cancel's abort.");
    await setImmediate();
    const afterRefusal = await within(host.getAuthentication(instanceId), 500, "The account after the refused cancel could not be read.");
    const later = await within(observe(host.cancelAuthentication(instanceId, flowId)).result, 500, "The later cancel did not settle.");
    const final = await within(host.getAuthentication(instanceId), 500, "The final account could not be read.");
    await watcher.stop();
    assert.equal(cancels[0], flowId);
    assert.equal(afterRefusal.flowId, flowId);
    assert.deepEqual({ afterRefusal: afterRefusal.phase, final: final.phase,
      laterReportedCanceled: later.status === "fulfilled" && later.value.phase === "canceled",
      publishedCanceled: watcher.states.some((state) => state.flowId === flowId && state.phase === "canceled") },
    { afterRefusal: "succeeded", final: "succeeded", laterReportedCanceled: false, publishedCanceled: false },
    "The refusal lost the completed progress and let later cancellation overwrite the successful attempt.");
    assert.equal(final.account.status, "authenticated");
    assert.equal(final.account.accountLabel, accountLabel);
  } finally {
    rescue.abort();
    await watcher.stop();
    await finishDisposal(host);
  }
});

test("a lost login reader keeps a terminal verdict open until recovery supplies proof", testOptions, async () => {
  const finishNativeSignIn = Promise.withResolvers<void>();
  const readerThrew = Promise.withResolvers<void>();
  const cancels: string[] = [];
  let signedIn = false;
  let canceled = false;
  const { host, instanceId } = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication({ ...instance, authenticationState: { read: () => account(signedIn) } }, (auth) => ({ ...auth,
      async *start({ attemptId }) {
        yield prompt(attemptId);
        await finishNativeSignIn.promise;
        if (canceled) return;
        signedIn = true;
        readerThrew.resolve();
        throw new Error("The reader lost its connection after native sign-in.");
      },
      cancel({ attemptId }) {
        cancels.push(attemptId);
        if (signedIn) return { status: "completed", outputs: [completed(attemptId)] };
        canceled = true;
        finishNativeSignIn.resolve();
        return { status: "canceled" };
      },
    })),
  });
  const watcher = watch(host, instanceId);

  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The terminal login did not reach its prompt.");
    finishNativeSignIn.resolve();
    await within(readerThrew.promise, 500, "The reader did not lose its connection after native sign-in.");
    await setImmediate();
    const beforeCancel = watcher.states.filter((state) => state.flowId === flowId).map((state) => state.phase);
    const recovered = await within(host.cancelAuthentication(instanceId, flowId), 500, "Cancel did not settle the readerless login.");
    await watcher.stop();
    assert.deepEqual(cancels, [flowId]);
    assert.equal(recovered.phase, "succeeded");
    assert.equal(recovered.account.status, "authenticated");
    assert.ok(!beforeCancel.includes("failed"), "The reader throw published failed before recovery supplied the success proof.");
    assert.deepEqual([...new Set(watcher.states.filter((state) => state.flowId === flowId && ["succeeded", "failed"].includes(state.phase))
      .map((state) => state.phase))], ["succeeded"]);
  } finally {
    finishNativeSignIn.resolve();
    await watcher.stop();
    await finishDisposal(host);
  }
});

test("a newer input prompt from a receipt admits the next terminal input", testOptions, async () => {
  const inputEntered = Promise.withResolvers<void>();
  const showBusy = Promise.withResolvers<void>();
  const busyPublished = Promise.withResolvers<void>();
  const releaseReceipt = Promise.withResolvers<void>();
  const rescue = new AbortController();
  const nativeInputs: string[] = [];
  const busyText = "Working";
  const nextOffset = initialPrompt.length + busyText.length;
  const { host, instanceId } = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication(instance, (auth) => ({ ...auth,
      async *start({ attemptId, signal }) {
        assert.ok(signal);
        yield prompt(attemptId);
        await showBusy.promise;
        if (signal.aborted) return;
        yield prompt(attemptId, busyText, initialPrompt.length, false);
        await waitForNativeAbort(signal, rescue.signal);
      },
      async respond({ attemptId, input }) {
        nativeInputs.push(input.data);
        if (nativeInputs.length !== 1) return { status: "completed" };
        inputEntered.resolve();
        await releaseReceipt.promise;
        return { status: "completed", outputs: [prompt(attemptId, "Enter next code", nextOffset)] };
      },
      cancel() {
        showBusy.resolve();
        return { status: "canceled" };
      },
    })),
  });
  const watcher = watch(host, instanceId, ({ interaction }) => {
    if (interaction?.kind === "terminal" && !interaction.acceptsInput) busyPublished.resolve();
  });
  const send = (flowId: string, data: string) => host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data } });

  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The terminal login did not reach its prompt.");
    const first = observe(send(flowId, "first"));
    await within(inputEntered.promise, 500, "The first input did not reach the provider.");
    showBusy.resolve();
    await within(busyPublished.promise, 500, "The reader's input-disabled prompt was not published.");
    releaseReceipt.resolve();
    const firstResult = await within(first.result, 500, "The first receipt did not settle.");
    assert.equal(firstResult.status, "fulfilled");
    const interaction = firstResult.value.interaction;
    assert.equal(interaction?.kind, "terminal");
    assert.equal(interaction.acceptsInput, true);
    assert.equal(interaction.outputOffset, nextOffset);
    const second = await within(observe(send(flowId, "second")).result, 500, "The second input did not settle.");
    assert.deepEqual({ nativeInputs, response: second.status }, { nativeInputs: ["first", "second"], response: "fulfilled" },
      "The runtime refused input despite the newer accepting prompt in the first receipt.");
  } finally {
    showBusy.resolve();
    releaseReceipt.resolve();
    rescue.abort();
    await watcher.stop();
    await finishDisposal(host);
  }
});
