// ------------------------------------------------------------------------------------------------
//                loginPromptFreshness.test.ts - A delayed receipt's older prompt does not reopen terminal input
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createAgentAuthenticationOutput } from "@agen-ai/agent-runtime";

import { AgentHostError, createInMemoryAgentSessionStore, type AgentHostAuthenticationState } from "../src/index.js";
import { finishDisposal, observe, setup, startTerminalLogin, testOptions, waitForNativeAbort, withAuthentication, within } from "./support/instrumentedProviders.js";

const terminalOf = ({ interaction }: AgentHostAuthenticationState) => interaction?.kind === "terminal" ? interaction : undefined;
const prompt = (attemptId: string, output: string, outputOffset: number, acceptsInput: boolean) => createAgentAuthenticationOutput({
  attemptId, status: "awaiting_user", occurredAt: new Date().toISOString(), interaction: { kind: "terminal", output, outputOffset, acceptsInput } });

test("a receipt carrying a prompt older than the reader's keeps terminal input closed, and the input never reaches the harness", testOptions, async () => {
  const entered = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const busy = Promise.withResolvers<void>();
  const rescue = new AbortController();
  const inputs: string[] = [];
  const { host, instanceId } = await setup({
    fake: { authentication: { flows: ["terminal"] } }, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication(instance, (auth) => ({ ...auth,
      async *start({ attemptId, signal }) {
        assert.ok(signal);
        yield prompt(attemptId, "Enter code", 0, true);
        await busy.promise;
        yield prompt(attemptId, "Working", 16, false);
        await waitForNativeAbort(signal, rescue.signal);
      },
      async respond({ attemptId, input }) {
        inputs.push(input.data);
        entered.resolve();
        await answered.promise;
        return { status: "completed", outputs: [prompt(attemptId, "Enter more", 6, true)] };
      },
      cancel: () => ({ status: "canceled" }),
    })),
  });
  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The terminal login did not reach its prompt.");
    const first = observe(host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "first" } }));
    await within(entered.promise, 500, "The first input did not reach the harness.");
    busy.resolve();
    for (let round = 0; round < 50 && terminalOf(await host.getAuthentication(instanceId))?.outputOffset !== 16; round += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    answered.resolve();
    assert.equal((await within(first.result, 500, "The first receipt did not settle.")).status, "fulfilled");
    const after = terminalOf(await host.getAuthentication(instanceId));
    assert.deepEqual({ offset: after?.outputOffset, accepts: after?.acceptsInput },
      { offset: 16, accepts: false }, "The older receipt prompt replaced the reader's newer one.");
    const second = await within(observe(host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "second" } })).result,
      500, "The second input did not settle.");
    assert.equal(second.status, "rejected");
    assert.ok(second.error instanceof AgentHostError);
    assert.deepEqual(inputs, ["first"]);
  } finally {
    busy.resolve();
    answered.resolve();
    rescue.abort();
    await finishDisposal(host);
  }
});
