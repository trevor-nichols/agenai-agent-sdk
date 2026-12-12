// ------------------------------------------------------------------------------------------------
//                authentication.test.ts - Harness authentication state, interactions, input and sign-out
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId } from "@agen-ai/agent-protocol";

import {
  AgentProviderContractError,
  AgentProviderRegistryError,
  createAgentAuthenticationOutput,
  createAgentLifecycleOutput,
  createAgentProviderRegistry,
  resolveAgentAuthenticationInteraction,
  validateAgentProviderAdapter,
  type AgentAuthenticationInteraction,
  type AgentProviderAuthentication,
  type AgentProviderDriver,
  type AgentProviderOutput,
} from "../src/index.js";
import {
  FAKE_AGENT_ACCOUNT_LABEL,
  FakeAgentAuthenticationError,
  createFakeAgentProvider,
} from "../src/testing/index.js";

const occurredAt = "2026-08-04T00:00:00.000Z";
const configuration = { kind: "selected" as const, revision: parseAgentConfigurationRevisionId("auth:1"), catalogRevision: 1, selections: [] };

function authenticationOf(outputs: AsyncIterator<AgentProviderOutput>) {
  return async () => {
    for (;;) {
      const next = await outputs.next();
      if (next.done) return undefined;
      if (next.value.kind === "authentication") return next.value.progress;
    }
  };
}

function withAuthentication(fake: ReturnType<typeof createFakeAgentProvider>, authentication: AgentProviderAuthentication): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, authentication } };
  } };
}

// ------------------------------------------------------------------------------------------------
//                Progress Interactions
// ------------------------------------------------------------------------------------------------

test("authentication progress refuses an interaction that contradicts its progress or exceeds its bounds", () => {
  const awaiting = { attemptId: "attempt:1", status: "awaiting_user" as const, occurredAt };
  const deviceCode = { kind: "device_code" as const, verificationUrl: "https://example.com/device", userCode: "ABCD-EFGH" };
  for (const interaction of [
    { kind: "browser", url: "https://example.com/login" },
    { kind: "terminal", output: "x".repeat(16_384), outputOffset: 12, acceptsInput: true },
    { kind: "command", command: "/usr/local/bin/harness", args: ["auth", "login"] },
  ] as const) {
    assert.deepEqual(createAgentAuthenticationOutput({ ...awaiting, interaction }).progress.interaction, interaction);
  }
  assert.deepEqual(createAgentAuthenticationOutput({ ...awaiting, verificationUrl: deviceCode.verificationUrl,
    userCode: deviceCode.userCode, interaction: deviceCode }).progress.interaction, deviceCode);
  for (const [name, input] of [
    ["an interaction after the user acted", { ...awaiting, status: "completed", interaction: { kind: "browser", url: "https://example.com/login" } }],
    ["a device code the progress does not report", { ...awaiting, verificationUrl: deviceCode.verificationUrl, userCode: "OTHER", interaction: deviceCode }],
    ["a plain-HTTP login URL", { ...awaiting, interaction: { kind: "browser", url: "http://example.com/login" } }],
    ["a login URL with user information", { ...awaiting, interaction: { kind: "browser", url: "https://user:secret@example.com/login" } }],
    ["a login URL whose parsed host carries user information", { ...awaiting, interaction: { kind: "browser", url: "https:///user:secret@example.com/login" } }],
    ["a device URL whose parsed host carries user information", { ...awaiting, verificationUrl: "https:///user:secret@example.com/device",
      userCode: "ABCD", interaction: { kind: "device_code", verificationUrl: "https:///user:secret@example.com/device", userCode: "ABCD" } }],
    ["terminal output over 16,384 characters", { ...awaiting, interaction: { kind: "terminal", output: "x".repeat(16_385), outputOffset: 0, acceptsInput: false } }],
    ["a command that is not an absolute path", { ...awaiting, interaction: { kind: "command", command: "harness", args: [] } }],
    ["a credentials form", { ...awaiting, interaction: { kind: "credentials", fields: ["apiKey"] } }],
  ] as const) {
    assert.throws(() => createAgentAuthenticationOutput(input as Parameters<typeof createAgentAuthenticationOutput>[0]), TypeError, name);
  }
});

// ------------------------------------------------------------------------------------------------
//                Adapter Validation
// ------------------------------------------------------------------------------------------------

test("typed input announces its dispatch only once the runtime's own checks passed, and the provider never sees the observer", async () => {
  const fake = createFakeAgentProvider({ authentication: { flows: ["terminal"] } });
  const order: string[] = [];
  let release = () => {};
  const scripted: AgentProviderAuthentication = {
    kind: "supported",
    async *start({ attemptId }) {
      const held = new Promise<void>((resolve) => { release = resolve; });
      yield createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt,
        interaction: { kind: "terminal", output: "Code: ", outputOffset: 0, acceptsInput: true } });
      await held;
    },
    cancel: async () => ({ status: "canceled" }),
    respond: async (input) => { order.push(`provider:${Object.keys(input).sort().join(",")}`); return { status: "accepted" }; },
  };
  const registry = await createAgentProviderRegistry({ drivers: [withAuthentication(fake, scripted)], definitions: [fake.definition] });
  const authentication = registry.requireInstance(fake.definition.instanceId).adapter.authentication;
  if (authentication.kind !== "supported" || authentication.respond === undefined) throw new Error("Expected a login port.");
  const respond = (attemptId: string, data = "123456") => Promise.resolve(authentication.respond!({ attemptId,
    input: { kind: "terminal", data }, onProviderExecutionStarted: () => { order.push("dispatched"); } }));

  await assert.rejects(respond("attempt:unknown"));
  const terminal = authentication.start({ attemptId: "attempt:observed", flow: "terminal" })[Symbol.asyncIterator]();
  await terminal.next();
  await assert.rejects(respond("attempt:observed", "x".repeat(4_097)));
  assert.deepEqual(order, [], "A refusal before dispatch announces nothing.");
  assert.equal((await respond("attempt:observed")).status, "accepted");
  assert.deepEqual(order, ["dispatched", "provider:attemptId,input"]);
  release();
  assert.equal((await terminal.next()).done, true);
  await registry.dispose();
});

test("a login's interaction must fit its flow, and input reaches only a running attempt that accepts it", async () => {
  const fake = createFakeAgentProvider({ authentication: { flows: ["device_code", "terminal"] } });
  const responses: string[] = [];
  let interaction: AgentAuthenticationInteraction = { kind: "terminal", output: "Code: ", outputOffset: 0, acceptsInput: true };
  let release = () => {};
  const scripted: AgentProviderAuthentication = {
    kind: "supported",
    async *start({ attemptId }) {
      const held = new Promise<void>((resolve) => { release = resolve; });
      yield createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt, interaction,
        ...(interaction.kind === "device_code" ? { verificationUrl: interaction.verificationUrl, userCode: interaction.userCode } : {}) });
      await held;
    },
    cancel: async () => ({ status: "canceled" }),
    respond: async ({ input }) => { responses.push(input.data); return { status: "accepted" }; },
  };
  const registry = await createAgentProviderRegistry({ drivers: [withAuthentication(fake, scripted)], definitions: [fake.definition] });
  const authentication = registry.requireInstance(fake.definition.instanceId).adapter.authentication;
  if (authentication.kind !== "supported" || authentication.respond === undefined) throw new Error("Expected a login port.");
  const refused = (code: string) => (error: unknown) => error instanceof AgentProviderContractError && error.code === code;
  const respond = (attemptId: string, data = "123456") => Promise.resolve(authentication.respond!({ attemptId, input: { kind: "terminal", data } }));

  const mismatched = authentication.start({ attemptId: "attempt:mismatch", flow: "device_code" })[Symbol.asyncIterator]();
  await assert.rejects(mismatched.next(), refused("output_capability_mismatch"));
  await assert.rejects(respond("attempt:unknown"), refused("input_operation_mismatch"));

  const terminal = authentication.start({ attemptId: "attempt:terminal", flow: "terminal" })[Symbol.asyncIterator]();
  await terminal.next();
  await assert.rejects(respond("attempt:terminal", "x".repeat(4_097)), refused("input_operation_mismatch"));
  assert.equal((await respond("attempt:terminal")).status, "accepted");
  release();
  assert.equal((await terminal.next()).done, true);
  await assert.rejects(respond("attempt:terminal"), refused("input_operation_mismatch"));

  for (const waiting of [
    { kind: "device_code" as const, verificationUrl: "https://example.com/device", userCode: "ABCD" },
    { kind: "terminal" as const, output: "Opening the browser.", outputOffset: 0, acceptsInput: false },
  ]) {
    interaction = waiting;
    const flow = waiting.kind === "device_code" ? "device_code" : "terminal";
    const attempt = authentication.start({ attemptId: `attempt:${flow}:closed`, flow })[Symbol.asyncIterator]();
    await attempt.next();
    await assert.rejects(respond(`attempt:${flow}:closed`), refused("input_operation_mismatch"));
    release();
    await attempt.return?.();
  }
  assert.deepEqual(responses, ["123456"]);
  await registry.dispose();
});

test("a receipt's newer prompt is the attempt's latest interaction, so the input it accepts reaches the harness", async () => {
  const fake = createFakeAgentProvider({ authentication: { flows: ["terminal"] } });
  const prompt = (attemptId: string, output: string, outputOffset: number, acceptsInput: boolean) => createAgentAuthenticationOutput({
    attemptId, status: "awaiting_user", occurredAt, interaction: { kind: "terminal", output, outputOffset, acceptsInput } });
  const busy = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const responses: string[] = [];
  const scripted: AgentProviderAuthentication = {
    kind: "supported",
    async *start({ attemptId }) {
      yield prompt(attemptId, "Code: ", 0, true);
      await busy.promise;
      yield prompt(attemptId, "Checking. ", 6, false);
      await finished.promise;
    },
    cancel: async () => ({ status: "canceled" }),
    async respond({ attemptId, input }) {
      responses.push(input.data);
      if (responses.length > 1) return { status: "completed" };
      entered.resolve();
      await answered.promise;
      return { status: "completed", outputs: [prompt(attemptId, "Next code: ", 16, true)] };
    },
  };
  const registry = await createAgentProviderRegistry({ drivers: [withAuthentication(fake, scripted)], definitions: [fake.definition] });
  const authentication = registry.requireInstance(fake.definition.instanceId).adapter.authentication;
  if (authentication.kind !== "supported" || authentication.respond === undefined) throw new Error("Expected a login port.");
  const respond = (data: string) => Promise.resolve(authentication.respond!({ attemptId: "attempt:receipt", input: { kind: "terminal", data } }));

  const terminal = authentication.start({ attemptId: "attempt:receipt", flow: "terminal" })[Symbol.asyncIterator]();
  await terminal.next();
  const first = respond("first");
  await entered.promise;
  busy.resolve();
  await terminal.next();
  await assert.rejects(respond("refused"), (error: unknown) => error instanceof AgentProviderContractError && error.code === "input_operation_mismatch");
  answered.resolve();
  assert.equal((await first).status, "completed");
  assert.equal((await respond("second")).status, "completed");
  assert.deepEqual(responses, ["first", "second"]);
  finished.resolve();
  assert.equal((await terminal.next()).done, true);
  await registry.dispose();
});

test("a delayed receipt's older prompt, or any prompt after a terminal outcome, never reopens input; its outputs are kept", async () => {
  for (const reader of ["newer prompt", "newer prompt, then a command", "newer prompt, then no interaction", "completed"] as const) {
    const fake = createFakeAgentProvider({ authentication: { flows: ["terminal"] } });
    const prompt = (attemptId: string, output: string, outputOffset: number, acceptsInput: boolean) => createAgentAuthenticationOutput({
      attemptId, status: "awaiting_user", occurredAt, interaction: { kind: "terminal", output, outputOffset, acceptsInput } });
    const moved = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const responses: string[] = [];
    const scripted: AgentProviderAuthentication = {
      kind: "supported",
      async *start({ attemptId }) {
        yield prompt(attemptId, "Code: ", 0, true);
        await moved.promise;
        yield reader === "completed" ? createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt })
          : prompt(attemptId, "Checking the code. ", 16, false);
        if (reader === "newer prompt, then a command") {
          yield createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt,
            interaction: { kind: "command", command: "/usr/local/bin/harness", args: ["login"] } });
        }
        if (reader === "newer prompt, then no interaction") yield createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt });
        await finished.promise;
      },
      cancel: async () => ({ status: "canceled" }),
      async respond({ attemptId, input }) {
        responses.push(input.data);
        entered.resolve();
        await answered.promise;
        return { status: "completed", outputs: [prompt(attemptId, "Again: ", 6, true)] };
      },
    };
    const registry = await createAgentProviderRegistry({ drivers: [withAuthentication(fake, scripted)], definitions: [fake.definition] });
    const authentication = registry.requireInstance(fake.definition.instanceId).adapter.authentication;
    if (authentication.kind !== "supported" || authentication.respond === undefined) throw new Error("Expected a login port.");
    const respond = (data: string) => Promise.resolve(authentication.respond!({ attemptId: "attempt:delayed", input: { kind: "terminal", data } }));

    const terminal = authentication.start({ attemptId: "attempt:delayed", flow: "terminal" })[Symbol.asyncIterator]();
    await terminal.next();
    const first = respond("first");
    await entered.promise;
    moved.resolve();
    await terminal.next();
    if (reader.includes(", then")) await terminal.next();
    answered.resolve();
    const receipt = await first;
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.outputs?.length, 1, `${reader}: the receipt's outputs were dropped.`);
    await assert.rejects(respond("second"), (error: unknown) => error instanceof AgentProviderContractError && error.code === "input_operation_mismatch",
      `${reader}: the delayed receipt reopened input.`);
    assert.deepEqual(responses, ["first"]);
    finished.resolve();
    assert.equal((await terminal.next()).done, true);
    await registry.dispose();
  }
});

for (const method of ["return", "throw"] as const)
test(`sign-in iterator ${method} releases the caller while the provider finishes its pending read`, async () => {
  const fake = createFakeAgentProvider({ authentication: { flows: ["browser"] } });
  const polling = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  let cleaned = false;
  const scripted: AgentProviderAuthentication = {
    kind: "supported",
    async *start({ attemptId }) {
      try {
        yield createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt,
          interaction: { kind: "browser", url: "https://example.com/login" } });
        polling.resolve();
        await reply.promise;
        yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt });
      } finally {
        cleaned = true;
        cleanup.resolve();
      }
    },
    cancel: async () => ({ status: "canceled" }),
  };
  const registry = await createAgentProviderRegistry({ drivers: [withAuthentication(fake, scripted)], definitions: [fake.definition] });
  const authentication = registry.requireInstance(fake.definition.instanceId).adapter.authentication;
  assert.equal(authentication.kind, "supported");
  const reader = authentication.start({ attemptId: "attempt:detach", flow: "browser" })[Symbol.asyncIterator]();
  assert.equal((await reader.next()).done, false);
  const pending = reader.next();
  await polling.promise;
  const done = { done: true, value: undefined };
  const cause = new Error("The login reader left.");
  try {
    const departure = method === "return" ? reader.return!() : assert.rejects(
      reader.throw!(cause), (error: unknown) => error === cause,
    ).then(() => done);
    assert.deepEqual(await Promise.race([departure, setImmediate("still waiting")]), done);
    assert.equal(cleaned, false);
    assert.deepEqual(await pending, done);
    assert.deepEqual(await reader.next(), done);
  } finally {
    reply.resolve();
    await reader.return?.();
    await cleanup.promise;
    await registry.dispose();
  }
});

test("a provider that declares only start and cancel keeps its port as before, and its URL and code imply the interaction", async () => {
  const fake = createFakeAgentProvider({ authentication: { flows: ["device_code"] } });
  const startCancelOnly: AgentProviderAuthentication = {
    kind: "supported",
    async *start({ attemptId }) {
      yield createAgentLifecycleOutput({ type: "process.started", occurredAt });
      yield createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt,
        verificationUrl: "https://example.com/device", userCode: "ABCD-EFGH" });
      yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt, accountLabel: "Plus" });
    },
    cancel: async () => ({ status: "canceled" }),
  };
  const instance = await fake.driver.materialize(fake.definition);
  const validated = validateAgentProviderAdapter(instance.capabilities, { ...instance.adapter, authentication: startCancelOnly });
  const authentication = validated.authentication;
  if (authentication.kind !== "supported") throw new Error("Expected a login port.");
  assert.deepEqual(Object.keys(authentication).sort(), ["cancel", "kind", "start"]);
  const outputs: AgentProviderOutput[] = [];
  for await (const output of authentication.start({ attemptId: "attempt:legacy", flow: "device_code" })) outputs.push(output);
  assert.deepEqual(outputs.map((output) => output.kind === "authentication" ? output.progress.status : output.kind),
    ["lifecycle", "awaiting_user", "completed"]);
  const awaiting = outputs[1]!.kind === "authentication" ? outputs[1]!.progress : undefined;
  assert.deepEqual(resolveAgentAuthenticationInteraction("device_code", awaiting!),
    { kind: "device_code", verificationUrl: "https://example.com/device", userCode: "ABCD-EFGH" });
  assert.equal((await authentication.cancel({ attemptId: "attempt:legacy" })).status, "canceled");
  await instance.dispose();
});

// ------------------------------------------------------------------------------------------------
//                Instance Authentication State
// ------------------------------------------------------------------------------------------------

test("the registry validates the reported sign-in state and drops fields the contract does not carry", async () => {
  const fake = createFakeAgentProvider();
  const stateDriver = (read: () => unknown): AgentProviderDriver => ({ ...fake.driver, async materialize(definition) {
    return { ...await fake.driver.materialize(definition), authenticationState: { read } } as Awaited<ReturnType<AgentProviderDriver["materialize"]>>;
  } });
  const readState = async (read: () => unknown) => {
    const registry = await createAgentProviderRegistry({ drivers: [stateDriver(read)], definitions: [fake.definition] });
    try { return await registry.requireInstance(fake.definition.instanceId).authenticationState!.read(); }
    finally { await registry.dispose(); }
  };
  await assert.rejects(readState(() => ({ status: "authenticated", checkedAt: occurredAt })),
    (error: unknown) => error instanceof AgentProviderContractError && error.code === "invalid_inventory");
  await assert.rejects(readState(() => ({ status: "unauthenticated", checkedAt: occurredAt, accountLabel: "someone" })),
    (error: unknown) => error instanceof AgentProviderContractError && error.code === "invalid_inventory");
  assert.deepEqual(await readState(() => ({ status: "authenticated", checkedAt: occurredAt, method: "api_key", token: "sk-live" })),
    { status: "authenticated", checkedAt: occurredAt, method: "api_key" });
  await assert.rejects(
    createAgentProviderRegistry({ drivers: [{ ...fake.driver, async materialize(definition) {
      return { ...await fake.driver.materialize(definition), authenticationState: { read: "signed-in" } } as never;
    } }], definitions: [fake.definition] }),
    (error: unknown) => error instanceof AgentProviderRegistryError && error.code === "instance_contract_mismatch",
  );
});

// ------------------------------------------------------------------------------------------------
//                Fake Harness Sign-In
// ------------------------------------------------------------------------------------------------

test("the fake harness signs in by API key, device code or terminal code, cancels natively and signs out", async () => {
  const fake = createFakeAgentProvider({ authentication: { flows: ["device_code", "terminal"], requireCredentials: true } });
  const keyed = { ...fake.definition, instanceId: parseAgentInstanceId("fake:keyed"), driverConfiguration: { apiKey: "sk-fake-test-key" } };
  const registry = await createAgentProviderRegistry({ drivers: [fake.driver], definitions: [keyed, fake.definition] });
  const keyedState = await registry.requireInstance(keyed.instanceId).authenticationState!.read();
  assert.deepEqual([keyedState.status, keyedState.method], ["authenticated", "api_key"]);
  assert.equal(JSON.stringify(keyedState).includes("sk-fake-test-key"), false);

  const instance = registry.requireInstance(fake.definition.instanceId);
  const authentication = instance.adapter.authentication;
  if (authentication.kind !== "supported") throw new Error("Expected a login port.");
  const state = () => instance.authenticationState!.read();
  const open = async (sessionId: string) => instance.adapter.createSession({ sessionId: parseAgentSessionId(sessionId),
    workingDirectory: "/workspace", configuration, onBindingCreated() {} });
  assert.equal((await state()).status, "unauthenticated");
  assert.equal((await instance.checkReadiness()).status, "missing_credentials");
  await assert.rejects(open("auth:refused"), FakeAgentAuthenticationError);

  const device = authenticationOf(authentication.start({ attemptId: "attempt:device", flow: "device_code" })[Symbol.asyncIterator]());
  const awaiting = await device();
  assert.equal(awaiting?.interaction?.kind, "device_code");
  if (awaiting?.interaction?.kind !== "device_code") throw new Error("Expected a device code.");
  assert.equal(awaiting.interaction.verificationUrl, "https://fake.example/device");
  fake.authentication.approve(awaiting.interaction.userCode);
  assert.deepEqual([(await device())?.status, (await state()).method, (await state()).accountLabel],
    ["completed", "harness_login", FAKE_AGENT_ACCOUNT_LABEL]);
  await (await open("auth:signed-in")).close({ reason: "idle" });
  assert.equal((await authentication.signOut!()).status, "completed");
  assert.equal((await state()).status, "unauthenticated");

  const terminalAttempt = async (attemptId: string, answer: (code: string) => string) => {
    const terminal = authenticationOf(authentication.start({ attemptId, flow: "terminal" })[Symbol.asyncIterator]());
    const prompt = await terminal();
    if (prompt?.interaction?.kind !== "terminal") throw new Error("Expected a terminal prompt.");
    const code = /code (\S+) to sign in/u.exec(prompt.interaction.output)![1]!;
    await authentication.respond!({ attemptId, input: { kind: "terminal", data: `${answer(code)}\n` } });
    return terminal();
  };
  assert.equal((await terminalAttempt("attempt:wrong", () => "WRONG"))?.status, "failed");
  assert.equal((await state()).status, "unauthenticated");
  assert.equal((await terminalAttempt("attempt:right", (code) => code))?.status, "completed");
  assert.equal((await state()).method, "harness_login");

  const canceled = authenticationOf(authentication.start({ attemptId: "attempt:cancel", flow: "device_code" })[Symbol.asyncIterator]());
  await canceled();
  await authentication.cancel({ attemptId: "attempt:cancel", reason: "user_requested" });
  assert.equal((await canceled())?.status, "canceled");
  assert.equal(await canceled(), undefined);
  assert.deepEqual(fake.snapshot().authentication.cancels, [{ attemptId: "attempt:cancel", reason: "user_requested" }]);
  await registry.dispose();
});

test("a receipt prompt newer than every terminal offset the attempt saw admits input, across command and interaction-free progress", async () => {
  for (const between of ["a command", "no interaction"] as const) {
    const fake = createFakeAgentProvider({ authentication: { flows: ["terminal"] } });
    const prompt = (attemptId: string, outputOffset: number, acceptsInput: boolean) => createAgentAuthenticationOutput({
      attemptId, status: "awaiting_user", occurredAt, interaction: { kind: "terminal", output: "Code: ", outputOffset, acceptsInput } });
    const moved = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const responses: string[] = [];
    const scripted: AgentProviderAuthentication = {
      kind: "supported",
      async *start({ attemptId }) {
        yield prompt(attemptId, 0, true);
        await moved.promise;
        yield prompt(attemptId, 16, false);
        yield between === "a command"
          ? createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt, interaction: { kind: "command", command: "/usr/local/bin/harness", args: ["login"] } })
          : createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt });
        await finished.promise;
      },
      cancel: async () => ({ status: "canceled" }),
      async respond({ attemptId, input }) {
        responses.push(input.data);
        if (responses.length > 1) return { status: "completed" };
        entered.resolve();
        await answered.promise;
        return { status: "completed", outputs: [prompt(attemptId, 25, true)] };
      },
    };
    const registry = await createAgentProviderRegistry({ drivers: [withAuthentication(fake, scripted)], definitions: [fake.definition] });
    const authentication = registry.requireInstance(fake.definition.instanceId).adapter.authentication;
    if (authentication.kind !== "supported" || authentication.respond === undefined) throw new Error("Expected a login port.");
    const respond = (data: string) => Promise.resolve(authentication.respond!({ attemptId: "attempt:newer", input: { kind: "terminal", data } }));

    const terminal = authentication.start({ attemptId: "attempt:newer", flow: "terminal" })[Symbol.asyncIterator]();
    await terminal.next();
    const first = respond("first");
    await entered.promise;
    moved.resolve();
    await terminal.next();
    await terminal.next();
    answered.resolve();
    assert.equal((await first).outputs?.length, 1);
    assert.equal((await respond("second")).status, "completed", `${between}: a newer accepting prompt did not admit input.`);
    assert.deepEqual(responses, ["first", "second"]);
    finished.resolve();
    assert.equal((await terminal.next()).done, true);
    await registry.dispose();
  }
});
