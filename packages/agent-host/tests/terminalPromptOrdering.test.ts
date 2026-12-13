// ------------------------------------------------------------------------------------------------
//                terminalPromptOrdering.test.ts - Delayed input receipts cannot rewind the terminal prompt
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createAgentAuthenticationOutput } from "@agen-ai/agent-runtime";

import { createInMemoryAgentSessionStore } from "../src/index.js";
import { finishDisposal, observe, refusal, setup, startTerminalLogin, testOptions, waitForNativeAbort, withAuthentication, within } from "./support/instrumentedProviders.js";

function prompt(attemptId: string, output: string, outputOffset: number, acceptsInput: boolean) {
  return createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status: "awaiting_user",
    interaction: { kind: "terminal", output, outputOffset, acceptsInput } });
}

test("an older accepting prompt on a delayed receipt cannot reopen terminal input", testOptions, async () => {
  const inputEntered = Promise.withResolvers<void>();
  const emitNewerPrompt = Promise.withResolvers<void>();
  const newerPublished = Promise.withResolvers<void>();
  const releaseReceipt = Promise.withResolvers<void>();
  const stopWatch = new AbortController();
  const rescueReader = new AbortController();
  const nativeInputs: string[] = [];
  const publications: { offset: number; acceptsInput: boolean }[] = [];
  const { host, instanceId } = await setup({
    fake: { authentication: { flows: ["terminal"] } }, host: { store: createInMemoryAgentSessionStore() },
    modify: (instance) => withAuthentication(instance, (auth) => ({ ...auth,
      async *start({ attemptId, signal }) {
        assert.ok(signal);
        yield prompt(attemptId, "Code: ", 0, true);
        await emitNewerPrompt.promise;
        if (signal.aborted) return;
        yield prompt(attemptId, "Working", 16, false);
        await waitForNativeAbort(signal, rescueReader.signal);
      },
      async respond({ attemptId, input }) {
        nativeInputs.push(input.data);
        if (nativeInputs.length !== 1) return { status: "failed", error: refusal("native_prompt_closed") };
        const older = prompt(attemptId, "Next code:", 6, true);
        inputEntered.resolve();
        await releaseReceipt.promise;
        return { status: "completed", outputs: [older] };
      },
      cancel() {
        emitNewerPrompt.resolve();
        return { status: "canceled" };
      },
    })),
  });
  const watch = observe((async () => {
    for await (const state of host.watchAuthentication(instanceId, stopWatch.signal)) {
      const interaction = state.interaction;
      if (interaction?.kind !== "terminal") continue;
      publications.push({ offset: interaction.outputOffset, acceptsInput: interaction.acceptsInput });
      if (interaction.outputOffset === 16 && !interaction.acceptsInput) newerPublished.resolve();
    }
  })());
  const send = (flowId: string, data: string) => host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data } });

  try {
    const flowId = await within(startTerminalLogin(host, instanceId), 500, "The login did not reach its terminal prompt.");
    const first = observe(send(flowId, "first"));
    await within(inputEntered.promise, 500, "The native provider did not take the first input.");
    emitNewerPrompt.resolve();
    await within(newerPublished.promise, 500, "The host did not publish the reader's offset-16 input-disabled prompt.");
    releaseReceipt.resolve();
    assert.equal((await within(first.result, 500, "The delayed first receipt did not settle.")).status, "fulfilled");
    const second = await within(observe(send(flowId, "second")).result, 500, "The second typed input did not settle.");
    stopWatch.abort();
    assert.equal((await watch.result).status, "fulfilled");
    const afterNewer = publications.slice(publications.findIndex(({ offset }) => offset === 16) + 1);
    assert.deepEqual({ rewound: afterNewer.filter(({ offset }) => offset === 6), nativeInputs, second: second.status },
      { rewound: [], nativeInputs: ["first"], second: "rejected" },
      "The older offset-6 receipt rewound the published prompt or let the second input reach the provider.");
  } finally {
    emitNewerPrompt.resolve();
    releaseReceipt.resolve();
    rescueReader.abort();
    stopWatch.abort();
    await watch.result;
    await finishDisposal(host);
  }
});
