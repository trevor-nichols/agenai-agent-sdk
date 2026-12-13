// ------------------------------------------------------------------------------------------------
//                terminalInputAfterCompletion.test.ts - Completed login progress keeps native input closed
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentProviderContractError, createAgentAuthenticationOutput, createAgentProviderRegistry, type AgentProviderDriver } from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";

function prompt(attemptId: string, output: string, outputOffset: number) {
  return createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status: "awaiting_user",
    interaction: { kind: "terminal", output, outputOffset, acceptsInput: true } });
}

test("a delayed accepting receipt cannot reopen a completed authentication reader", { timeout: 5_000 }, async () => {
  const fake = createFakeAgentProvider({ authentication: { flows: ["terminal"] } });
  const inputEntered = Promise.withResolvers<void>();
  const completeLogin = Promise.withResolvers<void>();
  const releaseReceipt = Promise.withResolvers<void>();
  const nativeInputs: string[] = [];
  let signedIn = false;
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const { adapter } = instance;
    assert.equal(adapter.authentication.kind, "supported");
    return { ...instance, adapter: { ...adapter, authentication: { ...adapter.authentication,
      async *start({ attemptId }) {
        yield prompt(attemptId, "Code: ", 0);
        await completeLogin.promise;
        if (!signedIn) return;
        yield createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status: "completed" });
      },
      async respond({ attemptId, input }) {
        nativeInputs.push(input.data);
        if (signedIn) return { status: "failed", error: { category: "provider", code: "native_login_ended",
          message: "The sign-in has already finished.", recovery: { kind: "none" } } };
        const older = prompt(attemptId, "Next code:", 6);
        inputEntered.resolve();
        await releaseReceipt.promise;
        return { status: "completed", outputs: [older] };
      },
      cancel() {
        completeLogin.resolve();
        return { status: signedIn ? "completed" : "canceled" };
      },
    } } };
  } };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  const { authentication } = registry.requireInstance(fake.definition.instanceId).adapter;
  assert.equal(authentication.kind, "supported");
  const respond = authentication.respond;
  assert.ok(respond);
  const attemptId = "delayed-input:terminal";
  const reader = authentication.start({ attemptId, flow: "terminal" })[Symbol.asyncIterator]();
  let first: Promise<unknown> | undefined;
  let furtherDispatches = 0;

  try {
    const waiting = await reader.next();
    assert.equal(waiting.done, false);
    assert.equal(waiting.value.kind, "authentication");
    assert.equal(waiting.value.progress.status, "awaiting_user");
    const responding = Promise.resolve(respond({ attemptId, input: { kind: "terminal", data: "first" } }));
    first = responding.catch(() => undefined);
    await inputEntered.promise;
    signedIn = true;
    completeLogin.resolve();
    const completed = await reader.next();
    assert.equal(completed.done, false);
    assert.equal(completed.value.kind, "authentication");
    assert.equal(completed.value.progress.status, "completed");

    releaseReceipt.resolve();
    assert.equal((await responding).status, "completed");
    // Keep the iterator at the completed output so end-of-iterator removal cannot mask reopened input.
    const further = await Promise.resolve(respond({ attemptId, input: { kind: "terminal", data: "second" },
      onProviderExecutionStarted() { furtherDispatches += 1; },
    })).then(() => ({ status: "fulfilled" } as const), (error: unknown) => ({ status: "rejected", error } as const));
    assert.deepEqual({ result: further.status, nativeInputs, furtherDispatches },
      { result: "rejected", nativeInputs: ["first"], furtherDispatches: 0 },
      "The runtime admitted further native input after the reader reported completed.");
    assert.equal(further.status, "rejected");
    assert.ok(further.error instanceof AgentProviderContractError);
    assert.equal(further.error.code, "input_operation_mismatch");
    assert.equal((await reader.next()).done, true);
  } finally {
    completeLogin.resolve();
    releaseReceipt.resolve();
    await first;
    await reader.return?.();
    await registry.dispose();
  }
});
