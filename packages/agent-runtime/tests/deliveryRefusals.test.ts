// ------------------------------------------------------------------------------------------------
//                deliveryRefusals.test.ts - What a validated delivery callback raises: the runtime's own refusal, or the application's failure - Dependencies: fake provider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import {
  parseAgentCapabilities, parseAgentConfigurationRevisionId, parseAgentOperationId, parseAgentOperationInvocationId,
  parseAgentProviderConversationId, parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId,
  type AgentTurnId,
} from "@agen-ai/agent-protocol";
import {
  AgentProviderContractError, createAgentEventOutput, createAgentProviderRegistry, isAgentRuntimeDeliveryRefusal,
  validateAgentProviderAdapter, type AgentCreateSessionInput, type AgentProviderAdapter, type AgentProviderDriver,
  type AgentProviderOutput, type AgentProviderSession, type AgentProviderSessionContext,
} from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";
import { deferred } from "./fixtures/hostBindings/harness.js";
import { supported as interactionSupport } from "./fixtures/sessionInteractions.js";

// ------------------------------------------------------------------------------------------------
//                The fake provider behind each route, and what its side of a callback sees
// ------------------------------------------------------------------------------------------------

/** `raw` validates a materialized instance's adapter directly, as a host without the registry does. */
const ROUTES = ["raw", "registry", "registry with reporter"] as const;
type Route = (typeof ROUTES)[number];
type OperationInput = Parameters<Extract<AgentProviderSession["operations"], { kind: "supported" }>["invokeOperation"]>[0];

async function openRoute(route: Route, provider: (adapter: AgentProviderAdapter) => AgentProviderAdapter) {
  const fake = createFakeAgentProvider();
  const reports: string[] = [];
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: provider(instance.adapter),
      ...(route === "registry with reporter" ? { reportApplicationCallbackFailure(field: string) { reports.push(field); } } : {}) };
  } };
  if (route === "raw") {
    const instance = await driver.materialize(fake.definition);
    return { providerKey: fake.definition.providerKey, reports, dispose: async () => { await instance.dispose(); },
      adapter: validateAgentProviderAdapter(parseAgentCapabilities(instance.capabilities), instance.adapter) };
  }
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  return { providerKey: fake.definition.providerKey, reports, dispose: async () => { await registry.dispose(); },
    adapter: registry.requireInstance(fake.definition.instanceId).adapter };
}

const sessionInput = (overrides: Partial<AgentCreateSessionInput> = {}): AgentCreateSessionInput => ({
  sessionId: parseAgentSessionId("refusal-session"), workingDirectory: "/host/workspace",
  configuration: { kind: "selected", revision: parseAgentConfigurationRevisionId("configuration:1"), catalogRevision: 1, selections: [] },
  onBindingCreated: () => undefined, ...overrides,
});

/** The provider's adapter with each session it opens rewritten. */
const rewriting = (rewrite: (session: AgentProviderSession, context: AgentProviderSessionContext) => AgentProviderSession) =>
  (adapter: AgentProviderAdapter): AgentProviderAdapter => ({ ...adapter, async createSession(input) {
    return rewrite(await adapter.createSession(input), input);
  } });

/** A provider whose operation runs `script` with the runtime's callbacks, then completes. */
const operating = (script: (input: OperationInput, context: AgentProviderSessionContext) => Promise<void>) => rewriting((session, context) => {
  if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
  return { ...session, operations: { ...session.operations, async invokeOperation(input) {
    await script(input, context);
    return { invocationId: input.invocation.invocationId, status: "completed" as const };
  } } };
});

let invocations = 0;
/** The application's invocation of the fake reset, settled to its status or its error. */
function invoke(session: AgentProviderSession, callbacks: Pick<OperationInput, "onOutput" | "onProviderExecutionStarted"> = {}) {
  if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
  invocations += 1;
  return Promise.resolve(session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId(`refusal:${invocations}`), operationId: parseAgentOperationId("fake.session.reset"),
      expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId(`refusal:${invocations}`), ...callbacks,
  })).then((result) => result.status, (error: unknown) => error);
}

const warning = (sessionId: AgentProviderSessionContext["sessionId"], turnId: AgentTurnId, message = "observed") => createAgentEventOutput({
  protocolVersion: 14, sessionId, turnId, occurredAt: "2026-11-28T00:00:00.000Z", type: "runtime.warning",
  payload: { code: "record_observation", message },
});

const RETURNED = Symbol("returned");
/** What a runtime callback gave the provider: the value it raised, or `RETURNED`. */
async function outcomeOf(call: () => unknown): Promise<unknown> {
  try { await call(); return RETURNED; } catch (value) { return value; }
}
const refused = (value: unknown) => ({ refusal: isAgentRuntimeDeliveryRefusal(value),
  code: value instanceof AgentProviderContractError ? value.code : value instanceof Error ? value.name : String(value) });

// ------------------------------------------------------------------------------------------------
//                Each refusal the runtime creates
// ------------------------------------------------------------------------------------------------

const refusals: Record<string, (route: Route) => Promise<unknown>> = {
  async "an execution report after its operation settled"(route) {
    let late!: { input: OperationInput; context: AgentProviderSessionContext };
    const opened = await openRoute(route, operating(async (input, context) => { input.onProviderExecutionStarted?.(); late = { input, context }; }));
    const session = await opened.adapter.createSession(sessionInput());
    try {
      assert.equal(await invoke(session), "completed");
      // Output after settlement still reaches the application; only a second report is refused.
      assert.equal(await outcomeOf(() => late.input.onOutput?.(warning(late.context.sessionId, late.input.observationTurnId))), RETURNED);
      return refused(await outcomeOf(() => late.input.onProviderExecutionStarted?.()));
    } finally { await session.close({ reason: "idle" }); await opened.dispose(); }
  },
  async "a second execution report, and output before the first"(route) {
    const seen: Record<string, unknown> = {};
    const opened = await openRoute(route, operating(async (input, context) => {
      seen.early = refused(await outcomeOf(() => input.onOutput?.(warning(context.sessionId, input.observationTurnId))));
      input.onProviderExecutionStarted?.();
      seen.second = refused(await outcomeOf(() => input.onProviderExecutionStarted?.()));
    }));
    const session = await opened.adapter.createSession(sessionInput());
    try { await invoke(session); return seen; } finally { await session.close({ reason: "idle" }); await opened.dispose(); }
  },
  async "output that fails validation"(route) {
    const seen: Record<string, unknown> = {};
    const opened = await openRoute(route, operating(async (input) => {
      input.onProviderExecutionStarted?.();
      seen.foreign = refused(await outcomeOf(() => input.onOutput?.(warning(parseAgentSessionId("another-session"), input.observationTurnId))));
      seen.malformed = refused(await outcomeOf(() => input.onOutput?.({ kind: "nonsense" } as unknown as AgentProviderOutput)));
    }));
    const session = await opened.adapter.createSession(sessionInput());
    try { await invoke(session); return seen; } finally { await session.close({ reason: "idle" }); await opened.dispose(); }
  },
  async "a callback after the session's stop, and an entered output the stop detached"(route) {
    const seen: Record<string, unknown> = {};
    const entered = deferred<void>();
    const resume = deferred<void>();
    const held = deferred<void>();
    const opened = await openRoute(route, operating(async (input, context) => {
      input.onProviderExecutionStarted?.();
      seen.detached = refused(await outcomeOf(() => input.onOutput?.(warning(context.sessionId, input.observationTurnId, "held"))));
      await resume.promise;
      seen.output = refused(await outcomeOf(() => input.onOutput?.(warning(context.sessionId, input.observationTurnId))));
      seen.start = refused(await outcomeOf(() => input.onProviderExecutionStarted?.()));
    }));
    const session = await opened.adapter.createSession(sessionInput());
    try {
      const operation = invoke(session, { async onOutput() { entered.resolve(); await held.promise; } });
      await entered.promise;
      const closed = Promise.resolve(session.close({ reason: "idle" }));
      resume.resolve();
      assert.equal(await closed, undefined);
      assert.equal((await operation as Error).name, "AbortError");
      return seen;
    } finally { held.resolve(); resume.resolve(); await opened.dispose(); }
  },
  async "an execution report once a concurrent mutation left the session unusable"(route) {
    const entered = deferred<void>();
    const resume = deferred<void>();
    let seen: unknown;
    const opened = await openRoute(route, rewriting((session) => {
      if (session.operations.kind !== "supported" || session.configuration.kind !== "selectable") throw new Error("The fake must offer both.");
      return { ...session,
        configuration: { ...session.configuration, async applyConfigurationSelection(input) {
          input.onProviderExecutionStarted?.();
          throw new Error("The fake configuration failed after it started.");
        } },
        operations: { ...session.operations, async invokeOperation(input) {
          entered.resolve();
          await resume.promise;
          seen = refused(await outcomeOf(() => input.onProviderExecutionStarted?.()));
          return { invocationId: input.invocation.invocationId, status: "completed" as const };
        } } };
    }));
    const session = await opened.adapter.createSession(sessionInput());
    try {
      const operation = invoke(session);
      await entered.promise;
      if (session.configuration.kind !== "selectable") throw new Error("The fake must offer configuration.");
      await assert.rejects(Promise.resolve(session.configuration.applyConfigurationSelection({ selection: { key: "model", expectedCatalogRevision: 1,
        expectedFieldRevision: 1, value: { fieldKind: "single_select", optionId: "fake-model-2" } } })), { name: "AgentProviderDelegatedOperationError" });
      resume.resolve();
      await operation;
      return seen;
    } finally { resume.resolve(); await session.close({ reason: "idle" }); await opened.dispose(); }
  },
  async "a repeated, an invalid and a branch-source binding"(route) {
    const seen: Record<string, unknown> = {};
    const source = { conversationId: parseAgentProviderConversationId("source-conversation"), historyAnchor: parseAgentProviderHistoryAnchor("source-history") };
    const opened = await openRoute(route, (adapter) => {
      if (adapter.branching.kind !== "through_turn") throw new Error("The fake must branch.");
      const native = adapter.branching;
      return { ...adapter,
        async createSession(input) {
          seen.invalid = refused(await outcomeOf(() => input.onBindingCreated(null as never)));
          const session = await adapter.createSession(input);
          seen.repeated = refused(await outcomeOf(() => input.onBindingCreated(session.binding)));
          return session;
        },
        branching: { kind: "through_turn", async branchSession(input) {
          seen.branchSource = refused(await outcomeOf(() => input.onBindingCreated(input.source.binding)));
          return native.branchSession(input);
        } } };
    });
    const created = await opened.adapter.createSession(sessionInput());
    if (opened.adapter.branching.kind !== "through_turn") throw new Error("The fake must branch.");
    const branched = await opened.adapter.branching.branchSession({ ...sessionInput({ sessionId: parseAgentSessionId("refusal-branch") }),
      source: { sessionId: parseAgentSessionId("source-session"), binding: source,
        throughTurn: { turnId: parseAgentTurnId("source-turn"), historyAnchor: source.historyAnchor } } });
    await branched.close({ reason: "idle" });
    await created.close({ reason: "idle" });
    await opened.dispose();
    return seen;
  },
  async "a binding that arrives after its opening failed"(route) {
    let late: (() => unknown) | undefined;
    const opened = await openRoute(route, (adapter) => ({ ...adapter, sessionInteractions: interactionSupport, async createSession(input) {
      let binding: unknown;
      const session = await adapter.createSession({ ...input, onBindingCreated(value) { binding = value; } });
      late = () => input.onBindingCreated(binding as never);
      return session;
    } }));
    await assert.rejects(Promise.resolve(opened.adapter.createSession(sessionInput({ interactions: { onRequest() {} } }))),
      { name: "AgentProviderContractError", code: "binding_callback_missing" });
    const seen = refused(await outcomeOf(() => late?.()));
    await opened.dispose();
    return seen;
  },
};

const expectedRefusals = {
  "an execution report after its operation settled": { refusal: true, code: "invalid_operation_result" },
  "a second execution report, and output before the first": {
    early: { refusal: true, code: "invalid_operation_result" }, second: { refusal: true, code: "invalid_operation_result" } },
  "output that fails validation": {
    foreign: { refusal: true, code: "output_session_mismatch" }, malformed: { refusal: true, code: "TypeError" } },
  "a callback after the session's stop, and an entered output the stop detached": {
    detached: { refusal: true, code: "session_closed" }, output: { refusal: true, code: "session_closed" }, start: { refusal: true, code: "session_closed" } },
  "an execution report once a concurrent mutation left the session unusable": { refusal: true, code: "session_unusable" },
  "a repeated, an invalid and a branch-source binding": {
    invalid: { refusal: true, code: "invalid_binding" }, repeated: { refusal: true, code: "binding_callback_repeated" },
    branchSource: { refusal: true, code: "branch_binding_reused" } },
  "a binding that arrives after its opening failed": { refusal: true, code: "session_unusable" },
};

for (const route of ROUTES) {
  test(`${route}: each refusal the runtime raises on a provider's delivery is recognised as the runtime's`, async (t) => {
    for (const [name, scenario] of Object.entries(refusals)) {
      await t.test(name, async () => {
        assert.deepEqual(await scenario(route), expectedRefusals[name as keyof typeof expectedRefusals]);
      });
    }
  });
}

// ------------------------------------------------------------------------------------------------
//                What the application throws, even in a refusal's shape
// ------------------------------------------------------------------------------------------------

for (const route of ROUTES) {
  test(`${route}: a binding after the application aborted its opening is declined with the application's own reason, never a refusal`, async () => {
    const opening = new AbortController();
    const reason = new Error("The application left the opening.");
    let seen: unknown;
    const opened = await openRoute(route, (adapter) => ({ ...adapter, sessionInteractions: interactionSupport, async createSession(input) {
      let binding: unknown;
      const session = await adapter.createSession({ ...input, onBindingCreated(value) { binding = value; } });
      opening.abort(reason);
      seen = await outcomeOf(() => input.onBindingCreated(binding as never));
      return session;
    } }));
    await Promise.resolve(opened.adapter.createSession(sessionInput({ signal: opening.signal, interactions: { onRequest() {} } }))).catch(() => undefined);
    await opened.dispose();
    assert.equal(seen, reason);
    assert.equal(isAgentRuntimeDeliveryRefusal(seen), false);
  });
}

for (const route of ROUTES) {
  test(`${route}: an application callback's failure is never the runtime's refusal, even with a refusal's class, code and cause`, async () => {
    const thrown: unknown[] = [];
    const seen: Record<string, unknown> = {};
    let foreignOutput!: () => unknown;
    const opened = await openRoute(route, (adapter) => operating(async (input, context) => {
      seen.start = await outcomeOf(() => input.onProviderExecutionStarted?.());
      if (input.invocation.invocationId.endsWith(":start")) return;
      seen.outputs = [];
      for (const message of ["thrown", "rejected", "accepted"]) {
        (seen.outputs as unknown[]).push(await outcomeOf(() => input.onOutput?.(warning(context.sessionId, input.observationTurnId, message))));
      }
      foreignOutput = () => input.onOutput?.(warning(parseAgentSessionId("another-session"), input.observationTurnId));
    })({ ...adapter, async createSession(input) {
      return adapter.createSession({ ...input, onBindingCreated(binding) {
        try { return input.onBindingCreated(binding); } catch (value) { seen.binding = value; throw value; }
      } });
    } }));
    const lookalike = (code: AgentProviderContractError["code"]): AgentProviderContractError => {
      const error = new AgentProviderContractError(opened.providerKey, code, "The application threw the runtime's shape.",
        { cause: new DOMException("stopped", "AbortError") });
      thrown.push(error);
      return error;
    };
    const failing = (code: AgentProviderContractError["code"]) => () => { throw lookalike(code); };
    const opening = await Promise.resolve(opened.adapter.createSession(sessionInput({ onBindingCreated: failing("binding_callback_repeated") })))
      .then((session) => session, (error: unknown) => error);
    const session = opening instanceof Error ? await opened.adapter.createSession(sessionInput({ sessionId: parseAgentSessionId("refusal-retry") })) : opening as AgentProviderSession;
    try {
      if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
      await Promise.resolve(session.operations.invokeOperation({
        invocation: { invocationId: parseAgentOperationInvocationId("refusal:start"), operationId: parseAgentOperationId("fake.session.reset"),
          expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId("refusal:start"), onProviderExecutionStarted: failing("invalid_operation_result"),
      })).catch(() => undefined);
      const startSeen = seen.start;
      let calls = 0;
      const status = await invoke(session, { onOutput() {
        calls += 1;
        if (calls === 1) throw lookalike("session_closed");
        if (calls === 2) return Promise.reject(lookalike("invalid_operation_result"));
      } });
      const reporting = route === "registry with reporter";
      assert.deepEqual({ calls, reports: opened.reports }, { calls: 3,
        reports: reporting ? ["onBindingCreated", "onProviderExecutionStarted", "onOutput", "onOutput"] : [] });
      // Without a reporter the provider receives each binding and output failure the application raised, that exact object;
      // a reported start's observer failure never reaches it, and with a reporter nothing does.
      const received = [seen.binding, startSeen, ...(seen.outputs as unknown[])];
      const [bindingFailure, , ...outputFailures] = thrown;
      const expected = reporting ? [undefined, RETURNED, RETURNED, RETURNED, RETURNED] : [bindingFailure, RETURNED, ...outputFailures, RETURNED];
      assert.equal(received.length, expected.length);
      received.forEach((value, index) => assert.equal(value, expected[index], `delivery ${index}`));
      assert.equal(reporting ? status : (status as Error).name, reporting ? "completed" : "AgentProviderDelegatedOperationError");
      for (const value of thrown) assert.equal(isAgentRuntimeDeliveryRefusal(value), false);
      // The runtime's own refusal is that object only: no copy, wrapper or carrier of it.
      const refusal = await outcomeOf(foreignOutput);
      assert.ok(refusal instanceof AgentProviderContractError && isAgentRuntimeDeliveryRefusal(refusal));
      const copies = [new AgentProviderContractError(refusal.providerKey, refusal.code, refusal.message, { cause: refusal.cause }),
        new Error("carried", { cause: refusal }), new AggregateError([refusal]), Object.assign(Object.create(AgentProviderContractError.prototype) as object, refusal),
        refusal.code, undefined, null];
      assert.deepEqual(copies.map(isAgentRuntimeDeliveryRefusal), copies.map(() => false));
    } finally { await session.close({ reason: "idle" }); await opened.dispose(); }
  });
}
