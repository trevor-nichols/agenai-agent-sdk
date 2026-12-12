// ------------------------------------------------------------------------------------------------
//                providerThrownErrors.test.ts - Sanitize all provider-originated opening errors
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import { AgentHostError, createInMemoryAgentSessionStore } from "../src/index.js";
import { canary, finishDisposal, observe, refusal, sessionId, setup, testOptions } from "./support/instrumentedProviders.js";

test("a provider-thrown AgentHostError cannot bypass the host's public error boundary", testOptions, async () => {
  const store = createInMemoryAgentSessionStore();
  const openings: string[] = [];
  const { fake, host, open } = await setup({
    host: { store },
    modify: (instance) => ({
      ...instance,
      adapter: {
        ...instance.adapter,
        async createSession(input) {
          openings.push(input.sessionId);
          const failure = new AgentHostError("agent_host_provider_failed", `Native opening failed with ${canary}`, {
            failure: refusal("native_open_failed"),
          });
          Object.defineProperty(failure, "cause", { value: new Error(canary) });
          throw failure;
        },
      },
    }),
  });
  try {
    const result = await observe(open()).result;
    assert.deepEqual(openings, [sessionId]);
    assert.deepEqual(fake.snapshot().createdSessionIds, []);
    assert.equal(await store.load(sessionId), null);
    assert.equal(result.status, "rejected");
    assert.ok(result.error instanceof AgentHostError);
    assert.deepEqual({
      messageContainsCanary: result.error.message.includes(canary),
      publicFieldsContainCanary: inspect(result.error, { showHidden: true, depth: null, customInspect: false }).includes(canary),
    }, { messageContainsCanary: false, publicFieldsContainCanary: false },
    "The opening error leaked provider text even though the provider threw the public host error class.");
  } finally {
    await finishDisposal(host);
  }
});
