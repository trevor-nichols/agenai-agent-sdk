// ------------------------------------------------------------------------------------------------
//                authenticationMethods.test.ts - Harness login methods listed and selected on start
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import {
  AgentProviderContractError,
  createAgentAuthenticationOutput,
  validateAgentProviderAdapter,
  type AgentProviderAuthentication,
  type AgentProviderAuthenticationStartInput,
} from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";

const occurredAt = "2026-11-19T00:00:00.000Z";

async function validated(authentication: AgentProviderAuthentication) {
  const fake = createFakeAgentProvider({ authentication: { flows: ["device_code", "browser"] } });
  const instance = await fake.driver.materialize(fake.definition);
  const adapter = validateAgentProviderAdapter(instance.capabilities, { ...instance.adapter, authentication });
  if (adapter.authentication.kind !== "supported") throw new Error("Expected a login port.");
  return { authentication: adapter.authentication, dispose: () => instance.dispose() };
}

function recording(starts: AgentProviderAuthenticationStartInput[], listMethods?: () => unknown): AgentProviderAuthentication {
  return {
    kind: "supported",
    async *start(input) {
      starts.push(input);
      yield createAgentAuthenticationOutput({ attemptId: input.attemptId, status: "completed", occurredAt });
    },
    cancel: async () => ({ status: "canceled" }),
    ...(listMethods ? { listMethods: listMethods as never } : {}),
  };
}

async function drain(outputs: AsyncIterable<unknown>): Promise<void> {
  for await (const _output of outputs) { /* drained */ }
}

test("a driver without listMethods validates and starts exactly as before", async () => {
  const starts: AgentProviderAuthenticationStartInput[] = [];
  const { authentication, dispose } = await validated(recording(starts));
  try {
    assert.deepEqual(Object.keys(authentication).sort(), ["cancel", "kind", "start"]);
    await drain(authentication.start({ attemptId: "attempt:plain", flow: "browser" }));
    assert.deepEqual(starts.map(({ attemptId, flow, methodId }) => ({ attemptId, flow, methodId })),
      [{ attemptId: "attempt:plain", flow: "browser", methodId: undefined }]);
  } finally {
    await dispose();
  }
});

test("the selected methodId reaches the provider's start, and listed methods come back validated", async () => {
  const starts: AgentProviderAuthenticationStartInput[] = [];
  const methods = [
    { defaultForFlow: true, methodId: "openai:chatgpt-browser", label: "OpenAI: Sign in with ChatGPT", flow: "browser" },
    { methodId: "xai:device", label: "xAI: SuperGrok Subscription", flow: "device_code" },
  ];
  const { authentication, dispose } = await validated(recording(starts, () => methods));
  try {
    assert.deepEqual(await authentication.listMethods?.(), methods);
    await drain(authentication.start({ attemptId: "attempt:xai", flow: "device_code", methodId: "xai:device" }));
    assert.equal(starts[0]?.methodId, "xai:device");
  } finally {
    await dispose();
  }
});

test("the validator still refuses an undeclared flow, and listed methods must be unique and use declared flows", async () => {
  for (const [label, methods] of [
    ["a flow the capabilities do not declare", [{ methodId: "harness:terminal", label: "Terminal", flow: "terminal" }]],
    ["two defaults for one flow", [
      { methodId: "one", flow: "browser", label: "One", defaultForFlow: true },
      { methodId: "two", flow: "browser", label: "Two", defaultForFlow: true },
    ]],
    ["a non-boolean default", [{ methodId: "one", flow: "browser", label: "One", defaultForFlow: "yes" }]],
    ["a duplicate method id", [{ methodId: "a:b", label: "One", flow: "browser" }, { methodId: "a:b", label: "Two", flow: "browser" }]],
    ["a label that is not canonical text", [{ methodId: "a:b", label: " padded ", flow: "browser" }]],
  ] as const) {
    const { authentication, dispose } = await validated(recording([], () => methods));
    try {
      await assert.rejects(Promise.resolve(authentication.listMethods?.()), AgentProviderContractError, label);
    } finally {
      await dispose();
    }
  }
  const { authentication, dispose } = await validated(recording([]));
  try {
    await assert.rejects(drain(authentication.start({ attemptId: "attempt:terminal", flow: "terminal", methodId: "a:b" })),
      (error: unknown) => error instanceof AgentProviderContractError && error.code === "input_capability_mismatch");
  } finally {
    await dispose();
  }
});
