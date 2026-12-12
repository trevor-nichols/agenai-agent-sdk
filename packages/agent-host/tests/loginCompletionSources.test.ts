// ------------------------------------------------------------------------------------------------
//                loginCompletionSources.test.ts - Login completion from a reader or a command receipt
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput, createAgentAuthenticationState, type AgentProviderOutput } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, createInMemoryAgentSessionStore } from "../src/index.js";
import { finishDisposal, observe, published, sessionId, setup, startTerminalLogin, testOptions, withAuthentication, within } from "./support/instrumentedProviders.js";

const terminal = { authentication: { flows: ["terminal"] } } as const;
const accountLabel = "completed-login@example.test";
const input = (flowId: string) => ({ flowId, input: { kind: "terminal" as const, data: "code" } });

function prompt(attemptId: string) {
  return createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt: new Date().toISOString(),
    interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true } });
}

function completed(attemptId: string) {
  return createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt: new Date().toISOString() });
}

function account(signedIn: boolean) {
  const checkedAt = new Date().toISOString();
  return createAgentAuthenticationState(signedIn ? { status: "authenticated", method: "harness_login", accountLabel, checkedAt }
    : { status: "unauthenticated", checkedAt });
}

/** A terminal login whose second read is held until the test settles it with the completed progress. */
async function completedLogin() {
  const terminalPull = Promise.withResolvers<void>();
  const terminalOutput = Promise.withResolvers<IteratorResult<AgentProviderOutput>>();
  const readerEnded = Promise.withResolvers<void>();
  const native = { signedIn: false, responds: 0 };
  const fixture = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication({ ...instance, authenticationState: { read: () => account(native.signedIn) } }, (auth) => ({ ...auth,
      start({ attemptId }) {
        return { [Symbol.asyncIterator]() {
          let pulls = 0;
          return { next(): Promise<IteratorResult<AgentProviderOutput>> {
            pulls += 1;
            if (pulls === 1) return Promise.resolve({ done: false, value: prompt(attemptId) });
            if (pulls === 2) {
              terminalPull.resolve();
              return terminalOutput.promise;
            }
            readerEnded.resolve();
            return Promise.resolve({ done: true, value: undefined });
          } };
        } };
      },
      respond() {
        native.responds += 1;
        return { status: "completed" };
      },
      cancel() {
        terminalOutput.resolve({ done: true, value: undefined });
        return { status: native.signedIn ? "completed" : "canceled" };
      },
    })),
  });
  return { ...fixture, native, terminalPull, terminalOutput, readerEnded };
}

test("input refused before native dispatch cannot fence a completed login", testOptions, async () => {
  const { fake, host, instanceId, open, native, terminalPull, terminalOutput, readerEnded } = await completedLogin();
  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The login did not reach its prompt.");
    await within(terminalPull.promise, 500, "The runtime did not enter its pull for terminal progress.");
    native.signedIn = true;
    terminalOutput.resolve({ done: false, value: completed(flowId) });
    // The input follows the host's publication of the completed read, which comes only after the runtime observed it.
    await within(published(host, instanceId, (state) => state.phase === "verifying" || state.phase === "succeeded"), 500,
      "The host never published the completed read.");
    const responding = observe(host.respondToAuthentication(instanceId, input(flowId)));
    const response = await within(responding.result, 500, "The input after terminal progress did not settle.");
    await within(readerEnded.promise, 500, "The completed reader never ended.");
    await setImmediate();
    const state = await within(host.getAuthentication(instanceId), 500, "The completed login could not be read.");
    const opening = await within(observe(open()).result, 500, "Session admission did not settle after completed login.");
    assert.equal(response.status, "rejected");
    assert.deepEqual({ nativeResponds: native.responds, cleanupError: response.error instanceof AgentHostCleanupError, phase: state.phase,
      opening: opening.status }, { nativeResponds: 0, cleanupError: false, phase: "succeeded", opening: "fulfilled" },
    "An input refused before dispatch must leave the successful login and session admission intact.");
    assert.equal(state.account.status, "authenticated");
    assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
  } finally {
    terminalOutput.resolve({ done: true, value: undefined });
    await finishDisposal(host);
  }
});

test("input racing the completed read in the same tick never fences or loses the completed login", testOptions, async () => {
  const { fake, host, instanceId, open, native, terminalPull, terminalOutput } = await completedLogin();
  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The login did not reach its prompt.");
    await within(terminalPull.promise, 500, "The runtime did not enter its pull for terminal progress.");
    native.signedIn = true;
    // The read and the input have no defined order: only the invariant is asserted.
    terminalOutput.resolve({ done: false, value: completed(flowId) });
    const responding = observe(host.respondToAuthentication(instanceId, input(flowId)));
    const response = await within(responding.result, 500, "The input raced terminal progress and did not settle.");
    await within(published(host, instanceId, (state) => state.phase === "succeeded"), 500, "The completed login was lost.");
    const state = await within(host.getAuthentication(instanceId), 500, "The completed login could not be read.");
    const opening = await within(observe(open()).result, 500, "Session admission did not settle after completed login.");
    const outcome = response.status === "rejected"
      ? { status: "refused before dispatch", ok: native.responds === 0 && !(response.error instanceof AgentHostCleanupError) }
      : { status: "dispatched and answered", ok: native.responds === 1 };
    assert.ok(outcome.ok, `The input was ${outcome.status} with ${native.responds} native responses.`);
    assert.deepEqual({ phase: state.phase, account: state.account.status, opening: opening.status },
      { phase: "succeeded", account: "authenticated", opening: "fulfilled" }, "A racing input must never fence or lose the completed login.");
    assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
  } finally {
    terminalOutput.resolve({ done: true, value: undefined });
    await finishDisposal(host);
  }
});

test("completed progress in an input receipt decides sign-in when the reader ends quietly", testOptions, async () => {
  const endReader = Promise.withResolvers<void>();
  const readerEnded = Promise.withResolvers<void>();
  const stopWatch = new AbortController();
  const phases: string[] = [];
  const nativeInputs: string[] = [];
  let signedIn = false;
  const { host, instanceId } = await setup({
    fake: terminal, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication({ ...instance, authenticationState: { read: () => account(signedIn) } }, (auth) => ({ ...auth,
      async *start({ attemptId }) {
        yield prompt(attemptId);
        await endReader.promise;
        readerEnded.resolve();
      },
      respond({ attemptId, input: incoming }) {
        nativeInputs.push(incoming.data);
        signedIn = true;
        endReader.resolve();
        return { status: "completed", outputs: [completed(attemptId)] };
      },
      cancel() {
        endReader.resolve();
        return { status: signedIn ? "completed" : "canceled" };
      },
    })),
  });
  const watch = observe((async () => {
    for await (const state of host.watchAuthentication(instanceId, stopWatch.signal)) phases.push(state.phase);
  })());

  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The login did not reach its terminal prompt.");
    await within(host.respondToAuthentication(instanceId, input(flowId)), 500, "The completed input command did not settle.");
    await within(readerEnded.promise, 500, "The reader did not end cleanly after native sign-in.");
    await setImmediate();
    const state = await within(host.getAuthentication(instanceId), 500, "The completed sign-in could not be read.");
    stopWatch.abort();
    assert.equal((await watch.result).status, "fulfilled");
    assert.deepEqual(nativeInputs, ["code"]);
    assert.deepEqual({ phase: state.phase, account: state.account.status, label: state.account.accountLabel, publishedFailed: phases.includes("failed") },
      { phase: "succeeded", account: "authenticated", label: accountLabel, publishedFailed: false },
      "The completed input receipt must publish successful sign-in when it supplies the only terminal output.");
  } finally {
    endReader.resolve();
    stopWatch.abort();
    await watch.result;
    await finishDisposal(host);
  }
});
