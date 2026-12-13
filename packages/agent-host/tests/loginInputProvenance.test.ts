// ------------------------------------------------------------------------------------------------
//                loginInputProvenance.test.ts - Typed input refused before dispatch, and input beside a held account read
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createAgentAuthenticationOutput, createAgentAuthenticationState, type AgentProviderOutput } from "@agen-ai/agent-runtime";

import { AgentHostCleanupError, AgentHostError } from "../src/index.js";
import { finishDisposal, observe, published, setup, startTerminalLogin, testOptions, withAuthentication, within } from "./support/instrumentedProviders.js";

const terminal = { authentication: { flows: ["terminal"] } } as const;
const input = (flowId: string) => ({ flowId, input: { kind: "terminal" as const, data: "code" } });
const prompt = (attemptId: string, acceptsInput: boolean, output: string) => createAgentAuthenticationOutput({ attemptId, status: "awaiting_user",
  occurredAt: new Date().toISOString(), interaction: { kind: "terminal", output, outputOffset: 0, acceptsInput } });

test("input refused before dispatch on a running login sends no cancel and decides nothing", testOptions, async () => {
  const pulled = Promise.withResolvers<void>();
  const held = Promise.withResolvers<IteratorResult<AgentProviderOutput>>();
  let responds = 0;
  let cancels = 0;
  const { host, instanceId } = await setup({
    fake: terminal,
    modify: (instance) => withAuthentication(instance, (auth) => ({ ...auth,
      start({ attemptId, signal }) {
        let pulls = 0;
        const ended = new Promise<IteratorResult<AgentProviderOutput>>((resolve) => {
          signal?.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true });
        });
        return { [Symbol.asyncIterator]: () => ({ next(): Promise<IteratorResult<AgentProviderOutput>> {
          pulls += 1;
          if (pulls === 1) return Promise.resolve({ done: false, value: prompt(attemptId, true, "Enter code") });
          if (pulls === 2) {
            pulled.resolve();
            return held.promise;
          }
          return ended;
        } }) };
      },
      respond() { responds += 1; return { status: "completed" }; },
      cancel() { cancels += 1; return { status: "canceled" }; },
    })),
  });
  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The login did not reach its prompt.");
    await within(pulled.promise, 500, "The runtime did not enter its next pull.");
    held.resolve({ done: false, value: prompt(flowId, false, "Checking the code") });
    // The input follows the host's publication of the prompt that takes no input, so the refusal comes before dispatch.
    await within(published(host, instanceId, (state) => state.interaction?.kind === "terminal" && !state.interaction.acceptsInput), 500,
      "The host never published the prompt that takes no input.");
    const refused = await within(observe(host.respondToAuthentication(instanceId, input(flowId))).result, 500, "The refused input did not settle.");
    await setImmediate();
    const state = await host.getAuthentication(instanceId);
    assert.equal(refused.status, "rejected");
    assert.ok(refused.error instanceof AgentHostError && !(refused.error instanceof AgentHostCleanupError));
    assert.deepEqual({ code: (refused.error as AgentHostError).code, responds, cancels, phase: state.phase },
      { code: "agent_host_authentication_input_unsupported", responds: 0, cancels: 0, phase: "waiting" },
      "Input that never reached the harness must leave its running login alone.");
  } finally {
    await finishDisposal(host);
  }
});

test("typed input resolves while the account read a sign-in the reader completed first is still held", testOptions, async () => {
  const receipt = Promise.withResolvers<void>();
  const readEntered = Promise.withResolvers<void>();
  const readHeld = Promise.withResolvers<void>();
  const readerEnd = Promise.withResolvers<void>();
  let signedIn = false;
  const { host, instanceId } = await setup({
    fake: terminal,
    modify: (instance) => withAuthentication({ ...instance, authenticationState: { async read() {
      if (signedIn) {
        readEntered.resolve();
        await readHeld.promise;
      }
      return createAgentAuthenticationState({ status: signedIn ? "authenticated" : "unauthenticated", checkedAt: new Date().toISOString(),
        ...(signedIn ? { method: "harness_login", accountLabel: "held-read@example.test" } : {}) });
    } } }, (auth) => ({ ...auth,
      async *start({ attemptId }) {
        yield prompt(attemptId, true, "Enter code");
        await receipt.promise;
        signedIn = true;
        yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt: new Date().toISOString() });
        await readerEnd.promise;
      },
      async respond() {
        receipt.resolve();
        await readEntered.promise;
        return { status: "completed" };
      },
      cancel() { readerEnd.resolve(); return { status: "completed" }; },
    })),
  });
  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The login did not reach its prompt.");
    const responded = await within(observe(host.respondToAuthentication(instanceId, input(flowId))).result, 500,
      "Typed input waited for the account read its sign-in started.");
    assert.equal(responded.status, "fulfilled");
    readHeld.resolve();
    readerEnd.resolve();
  } finally {
    readHeld.resolve();
    readerEnd.resolve();
    await finishDisposal(host);
  }
});
