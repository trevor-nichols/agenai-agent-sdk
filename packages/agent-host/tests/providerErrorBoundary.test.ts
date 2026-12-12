// ------------------------------------------------------------------------------------------------
//                providerErrorBoundary.test.ts - Public provider errors and login cleanup failures
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import { createAgentAuthenticationOutput, defineAgentProviderDriver } from "@agen-ai/agent-runtime";
import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, AgentHostError, createAgentHost } from "../src/index.js";
import { canary, hostError, observe, refusal, setup, startTerminalLogin, testOptions, withAuthentication } from "./support/instrumentedProviders.js";

test("Cancel and disposal report a login output iterator's failed cleanup", testOptions, async (t) => {
  for (const operation of ["cancel", "dispose"] as const) {
    await t.test(operation, async () => {
      const canceled = Promise.withResolvers<void>();
      const enteredReturn = Promise.withResolvers<void>();
      const releaseReturn = Promise.withResolvers<void>();
      const effects: string[] = [];
      const occurredAt = new Date().toISOString();
      const { fake, host, instanceId, open } = await setup({
        fake: { authentication: { flows: ["terminal"] } },
        modify: (instance) => withAuthentication(instance, (auth) => ({
          ...auth,
          async *start({ attemptId }) {
            effects.push(`login:${attemptId}`);
            try {
              yield createAgentAuthenticationOutput({
                attemptId, occurredAt, status: "awaiting_user",
                interaction: { kind: "terminal", output: "Enter the login code", outputOffset: 0, acceptsInput: true },
              });
              await canceled.promise;
              yield createAgentAuthenticationOutput({ attemptId, occurredAt, status: "canceled" });
            } finally {
              effects.push("iterator return entered");
              enteredReturn.resolve();
              await releaseReturn.promise;
              effects.push("iterator return failed");
              throw new Error("The native login iterator could not finish cleanup.");
            }
          },
          async cancel({ attemptId, reason }) {
            effects.push(`cancel:${attemptId}:${reason}`);
            canceled.resolve();
            return { status: "accepted" };
          },
        })),
      });
      const flowId = await startTerminalLogin(host, instanceId);
      const ending = operation === "cancel"
        ? observe(host.cancelAuthentication(instanceId, flowId))
        : observe(host.dispose());
      await enteredReturn.promise;
      try {
        // The runtime owns the provider's return and releases the reader at once, so a cancel need not wait for it; it
        // still never reports success while the attempt's cleanup is unconfirmed. A failed background return is itself
        // reported nowhere yet (MS012 residual, runtime ledger).
        if (operation === "cancel") assert.notEqual(ending.status(), "fulfilled", "Cancel reported success before native cleanup.");
        else assert.equal(ending.status(), "pending", "The host must own the login reader until native return settles.");
        assert.equal(fake.snapshot().instanceDisposeCount, 0);
        if (operation === "cancel") await assert.rejects(open(), hostError("agent_host_authentication_in_progress"));
      } finally {
        releaseReturn.resolve();
      }

      const result = await ending.result;
      assert.deepEqual(effects, [
        `login:${flowId}`,
        `cancel:${flowId}:${operation === "cancel" ? "user_requested" : "shutdown"}`,
        "iterator return entered",
        "iterator return failed",
      ]);
      assert.deepEqual(fake.snapshot().createdSessionIds, []);
      assert.equal(result.status, "rejected", `${operation} reported success after native iterator return failed.`);
      const error = result.error;
      const failure = error instanceof AgentHostCleanupError ? error.errors[0] : error;
      assert.ok(failure instanceof AgentHostError, "The cleanup failure must surface as a public host error.");
      if (operation === "cancel" && !(error instanceof AgentHostCleanupError)) {
        assert.equal((await host.getAuthentication(instanceId)).phase, "failed");
      }
    });
  }
});

// ------------------------------------------------------------------------------------------------
//                Public Error Boundary
// ------------------------------------------------------------------------------------------------

function assertNoCanary(value: unknown, label: string) {
  assert.equal(inspect(value, { showHidden: true, depth: null, customInspect: false }).includes(canary), false,
    `${label} exposes provider text in a public error field.`);
}

function assertFailureMetadata(value: unknown, code: string) {
  assert.ok(value && typeof value === "object" && "message" in value && typeof value.message === "string",
    "Expected sanitized provider failure metadata.");
  const { message: _message, ...metadata } = value;
  const { message: _providerMessage, ...expected } = refusal(code);
  assert.deepEqual(metadata, expected);
}

test("Materialization errors, steering refusals and authentication command failures sanitize every public field", testOptions, async (t) => {
  await t.test("driver materialization and nested cause", async () => {
    const fake = createFakeAgentProvider();
    const code = "native_materialization_failed";
    const attempts: string[] = [];
    const driver = defineAgentProviderDriver({
      providerKey: fake.definition.providerKey,
      supportsMultipleInstances: true,
      parseConfiguration: () => ({}),
      createInstance({ instanceId }) {
        attempts.push(instanceId);
        throw Object.assign(new Error(canary, { cause: new Error(canary) }), { agentError: refusal(code) });
      },
    });

    const result = await observe(createAgentHost({ drivers: [driver], instances: [fake.definition] })).result;
    assert.deepEqual(attempts, [fake.definition.instanceId]);
    assert.equal(result.status, "rejected");
    assertNoCanary(result.error, "createAgentHost rejection");
    assert.ok(result.error instanceof AgentHostError);
    assertFailureMetadata(result.error.failure, code);
  });

  await t.test("rejected steering receipt", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const code = "native_steering_refused";
    const { fake, host, open } = await setup({
      fake: { steeringResult: { status: "rejected", error: refusal(code) } },
    });
    const session = await open();
    const run = observe(session.run("Keep the turn active for steering.", {
      async onEvent(event) {
        if (event.type !== "turn.started") return;
        started.resolve();
        await release.promise;
      },
    }));
    await started.promise;
    assert.ok(session.steer);
    const parts = [{ type: "text", text: "Change direction." }] as const;
    let receipt;
    try {
      receipt = await session.steer({ parts });
    } finally {
      release.resolve();
    }
    assert.equal((await run.result).status, "fulfilled");
    await host.dispose();

    assert.equal(fake.snapshot().turnIds.length, 1);
    assert.deepEqual(fake.snapshot().steeringInputs, [{ turnId: fake.snapshot().turnIds[0], parts }]);
    assert.equal(receipt.status, "rejected");
    assertNoCanary(receipt.error, "steering receipt");
    assertFailureMetadata(receipt.error, code);
  });

  for (const command of ["cancel", "respond", "signOut"] as const) {
    await t.test(`${command} refusal carries metadata`, async () => {
      const calls: string[] = [];
      const code = `native_${command.toLowerCase()}_refused`;
      const { fake, host, instanceId } = await setup({
        fake: { authentication: { flows: ["terminal"] } },
        modify: (instance) => withAuthentication(instance, (auth) => ({
          ...auth,
          async [command]() {
            calls.push(command);
            if (command === "cancel" && calls.length > 1) return { status: "canceled" };
            return { status: "failed", error: refusal(code) };
          },
        })),
      });
      const flowId = command === "signOut" ? null : await startTerminalLogin(host, instanceId);
      const result = await observe(flowId === null ? host.signOut(instanceId) : command === "cancel"
        ? host.cancelAuthentication(instanceId, flowId)
        : host.respondToAuthentication(instanceId, { flowId, input: { kind: "terminal", data: "123456" } })).result;
      const state = await host.getAuthentication(instanceId);
      await host.dispose();

      assert.deepEqual(calls, command === "cancel" ? ["cancel", "cancel"] : [command],
        "A refused cancel leaves the login to disposal's recovery cancel.");
      assert.deepEqual(fake.snapshot().authentication.attempts, flowId === null ? [] : [{ attemptId: flowId, flow: "terminal" }]);
      // A refused native cancel leaves the login running, so its sign-in may still win.
      assert.equal(state.phase, command === "cancel" ? "waiting" : "failed");
      assert.equal(result.status, "rejected");
      assertNoCanary({ error: result.error, state }, `${command} refusal`);
      assert.ok(result.error instanceof AgentHostError);
      assert.equal(result.error.code, "agent_host_authentication_failed");
      assertFailureMetadata(result.error.failure, code);
    });
  }
});
