// ------------------------------------------------------------------------------------------------
//                loginCommandIsolation.test.ts - Login commands keep their own attempt and pending input
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput, createAgentAuthenticationState } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, createInMemoryAgentSessionStore } from "../src/index.js";
import { finishDisposal, observe, refusal, setup, startTerminalLogin, testOptions, waitForNativeAbort, withAuthentication, within } from "./support/instrumentedProviders.js";

const terminal = { authentication: { flows: ["terminal"] } } as const;
const start = { flow: "terminal" } as const;
const input = (flowId: string, data: string) => ({ flowId, input: { kind: "terminal" as const, data } });
const terminalPhases = new Set(["canceled", "expired", "failed", "succeeded"]);

function prompt(attemptId: string) {
  return createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt: new Date().toISOString(),
    interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true } });
}

test("cancel returns the ended attempt's state even when a successor starts first", testOptions, async () => {
  const inputEntered = Promise.withResolvers<void>();
  const releaseInput = Promise.withResolvers<void>();
  const cancelConfirmed = Promise.withResolvers<void>();
  const rescue = new AbortController();
  const attempts: string[] = [];
  const cancels: string[] = [];
  const { host, instanceId } = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication(instance, (auth) => ({ ...auth,
      async *start({ attemptId, signal }) {
        assert.ok(signal);
        attempts.push(attemptId);
        yield prompt(attemptId);
        await waitForNativeAbort(signal, rescue.signal);
      },
      async respond() {
        inputEntered.resolve();
        await releaseInput.promise;
        return { status: "failed", error: refusal("input_lost_to_cancel") };
      },
      cancel({ attemptId }) {
        cancels.push(attemptId);
        cancelConfirmed.resolve();
        return { status: "canceled" };
      },
    })),
  });

  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "Attempt A did not reach its prompt.");
    const responding = observe(host.respondToAuthentication(instanceId, input(flowId, "held code")));
    await within(inputEntered.promise, 500, "The held input did not enter the provider.");
    const successor = observe(host.startAuthentication(instanceId, start));
    const cancel = observe(host.cancelAuthentication(instanceId, flowId));
    await within(cancelConfirmed.promise, 500, "The provider did not confirm A's cancel.");
    await setImmediate();
    releaseInput.resolve();

    const [ended, next] = await within(Promise.all([cancel.result, successor.result, responding.result]), 500,
      "The canceled flow and its queued successor did not settle.");
    assert.equal(ended.status, "fulfilled");
    assert.equal(next.status, "fulfilled");
    assert.notEqual(next.value.flowId, flowId);
    assert.deepEqual(attempts, [flowId, next.value.flowId]);
    assert.deepEqual(cancels, [flowId]);
    assert.equal(ended.value.flowId, flowId, `Cancel for A returned the successor's ${ended.value.phase} state.`);
    assert.ok(terminalPhases.has(ended.value.phase), `Cancel for A returned nonterminal phase ${ended.value.phase}.`);
  } finally {
    releaseInput.resolve();
    rescue.abort();
    await finishDisposal(host);
  }
});

test("an accepted cancel leaves the watcher free to observe sign-in succeeding first", testOptions, async () => {
  const accepted = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const stopWatch = new AbortController();
  const succeeded = Promise.withResolvers<void>();
  const phases: string[] = [];
  const cancels: string[] = [];
  let signedIn = false;
  let nativeCanceled = false;
  const { host, instanceId } = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication({ ...instance, authenticationState: { read() {
      const checkedAt = new Date().toISOString();
      return createAgentAuthenticationState(signedIn ? { status: "authenticated", method: "harness_login", checkedAt } : { status: "unauthenticated", checkedAt });
    } } }, (auth) => ({ ...auth,
      async *start({ attemptId }) {
        yield prompt(attemptId);
        await complete.promise;
        if (nativeCanceled) return;
        signedIn = true;
        yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt: new Date().toISOString() });
      },
      cancel({ attemptId }) {
        cancels.push(attemptId);
        if (cancels.length === 1) {
          accepted.resolve();
          return { status: "accepted" };
        }
        nativeCanceled = !signedIn;
        complete.resolve();
        return { status: signedIn ? "completed" : "canceled" };
      },
    })),
  });
  const watch = observe((async () => {
    for await (const state of host.watchAuthentication(instanceId, stopWatch.signal)) {
      phases.push(state.phase);
      if (state.phase === "succeeded") succeeded.resolve();
    }
  })());

  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The login did not reach its prompt.");
    const cancel = observe(host.cancelAuthentication(instanceId, flowId));
    await within(accepted.promise, 500, "The native cancel did not return accepted.");
    await setImmediate();
    complete.resolve();
    await within(succeeded.promise, 500, "The watcher did not receive the completed sign-in.");
    await within(cancel.result, 500, "The public cancel did not settle alongside sign-in.");
    stopWatch.abort();
    assert.equal((await watch.result).status, "fulfilled");
    assert.deepEqual({ firstTerminal: phases.find((phase) => terminalPhases.has(phase)), canceled: phases.includes("canceled") },
      { firstTerminal: "succeeded", canceled: false }, "An accepted cancel published canceled before the reader's successful sign-in.");
    assert.equal(cancels[0], flowId);
  } finally {
    complete.resolve();
    stopWatch.abort();
    await watch.result;
    await finishDisposal(host);
  }
});

test("a queued input cannot reach the provider while the previous accepted input is unsettled", testOptions, async () => {
  const inputEntered = Promise.withResolvers<void>();
  const acceptInput = Promise.withResolvers<void>();
  const rescue = new AbortController();
  const deliveries: string[] = [];
  const cancels: string[] = [];
  let nativeInputUnsettled = false;
  const { host, instanceId } = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication(instance, (auth) => ({ ...auth,
      async *start({ attemptId, signal }) {
        assert.ok(signal);
        yield prompt(attemptId);
        await waitForNativeAbort(signal, rescue.signal);
      },
      async respond({ input: incoming }) {
        deliveries.push(incoming.data);
        if (nativeInputUnsettled) return { status: "accepted" };
        nativeInputUnsettled = true;
        inputEntered.resolve();
        await acceptInput.promise;
        return { status: "accepted" };
      },
      cancel({ attemptId }) {
        cancels.push(attemptId);
        nativeInputUnsettled = false;
        return { status: "canceled" };
      },
    })),
  });
  let secondInput: Promise<unknown> | undefined;

  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The login did not reach its prompt.");
    const first = observe(host.respondToAuthentication(instanceId, input(flowId, "first")));
    const second = observe(host.respondToAuthentication(instanceId, input(flowId, "second")));
    secondInput = second.result;
    await within(inputEntered.promise, 500, "The first typed input did not reach the provider.");
    acceptInput.resolve();
    const accepted = await within(first.result, 500, "The first accepted input did not expose its cleanup owner.");
    assert.equal(accepted.status, "rejected");
    assert.ok(accepted.error instanceof AgentHostCleanupError);
    await setImmediate();
    assert.deepEqual(deliveries, ["first"], "The second input reached the provider while the first was still unsettled.");
    assert.equal(nativeInputUnsettled, true);
    assert.deepEqual(cancels, []);
    if (second.status() !== "pending") {
      const queued = await second.result;
      assert.equal(queued.status, "rejected");
      assert.equal(queued.error, accepted.error);
    }
  } finally {
    acceptInput.resolve();
    rescue.abort();
    await finishDisposal(host);
    await secondInput;
  }
});
