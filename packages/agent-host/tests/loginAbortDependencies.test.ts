// ------------------------------------------------------------------------------------------------
//                loginAbortDependencies.test.ts - Login cleanup that needs the attempt's abort
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createAgentAuthenticationOutput } from "@agen-ai/agent-runtime";

import {
  finishDisposal, observe, setup, startTerminalLogin, testOptions, waitForNativeAbort, withAuthentication, within,
} from "./support/instrumentedProviders.js";

const terminalOptions = { authentication: { flows: ["terminal"] } } as const;

for (const operation of ["cancelAuthentication", "dispose active login", "dispose completed login"] as const) {
  test(`${operation} aborts an attempt before waiting on its cleanup`, testOptions, async () => {
    const publishCompleted = Promise.withResolvers<void>();
    const cleanupEntered = Promise.withResolvers<void>();
    const cleanupEnded = Promise.withResolvers<void>();
    const fixtureCleanup = new AbortController();
    const effects: string[] = [];
    const cancels: Array<{ id: string; reason: string | undefined }> = [];
    const terminal = operation === "dispose completed login";
    const { fake, host, instanceId } = await setup({
      fake: terminalOptions,
      modify: (instance) => withAuthentication({
        ...instance,
        async dispose() {
          effects.push("instance disposed");
          await instance.dispose();
        },
      }, (auth) => ({
        ...auth,
        async *start({ attemptId, signal }) {
          assert.ok(signal);
          const occurredAt = new Date().toISOString();
          try {
            yield createAgentAuthenticationOutput({
              attemptId, occurredAt, status: "awaiting_user",
              interaction: { kind: "terminal", output: "Enter code", outputOffset: 0, acceptsInput: true },
            });
            if (terminal) {
              await publishCompleted.promise;
              effects.push("completed published");
              yield createAgentAuthenticationOutput({ attemptId, occurredAt, status: "completed" });
            }
          } finally {
            cleanupEntered.resolve();
            const aborted = await waitForNativeAbort(signal, fixtureCleanup.signal);
            effects.push(aborted ? "reader cleaned up after abort" : "fixture released reader");
            cleanupEnded.resolve();
          }
        },
        async cancel({ attemptId, reason }) {
          cancels.push({ id: attemptId, reason });
          await cleanupEnded.promise;
          effects.push("cancel confirmed");
          return { status: "canceled" };
        },
      })),
    });

    let stopping: Promise<unknown> | undefined;
    try {
      const flowId = await startTerminalLogin(host, instanceId);
      if (terminal) publishCompleted.resolve();
      await cleanupEntered.promise;
      const pending = observe<unknown>(operation === "cancelAuthentication"
        ? host.cancelAuthentication(instanceId, flowId)
        : host.dispose());
      stopping = pending.result;
      const result = await within(pending.result, 1_000,
        `${operation} waited for reader cleanup without aborting the attempt that would release it.`);
      assert.equal(result.status, "fulfilled");
      if (operation === "cancelAuthentication") await host.dispose();

      assert.ok(effects.includes("reader cleaned up after abort"));
      if (terminal) assert.equal(effects[0], "completed published");
      else {
        assert.deepEqual(cancels, [{ id: flowId, reason: operation === "cancelAuthentication" ? "user_requested" : "shutdown" }]);
        assert.deepEqual(effects, ["reader cleaned up after abort", "cancel confirmed", "instance disposed"]);
      }
      assert.equal(effects.at(-1), "instance disposed");
      assert.equal(fake.snapshot().instanceDisposeCount, 1);
    } finally {
      publishCompleted.resolve();
      fixtureCleanup.abort();
      await finishDisposal(host);
      await stopping;
    }
  });
}
