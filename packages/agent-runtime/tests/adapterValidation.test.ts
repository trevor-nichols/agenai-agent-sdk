// ------------------------------------------------------------------------------------------------
//                adapterValidation.test.ts - Capability and session invariant coverage
// ------------------------------------------------------------------------------------------------

import { fixtureTurn, collectToRequest, resolveAndCollectTurn } from "./fixtures/turnExecution.js";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import {
  AGENT_COLLABORATION_GRAPH_LIMITS,
  AGENT_PROTOCOL_TURN_INPUT_CONTENT_BYTES_LIMIT,
  parseAgentArtifactId,
  parseAgentApprovalOptionId,
  parseAgentCollaborationId,
  parseAgentCapabilities,
  parseAgentConfigurationRevisionId,
  parseAgentGeneratedResourceDescriptor,
  parseAgentEnvironmentId,
  parseAgentContentReferenceInputPart,
  parseAgentGeneratedResourceId,
  parseAgentIsoDateTime,
  parseAgentItemId,
  parseAgentOperationId,
  parseAgentOperationInvocationId,
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentProviderKey,
  parseAgentRequestFieldId,
  parseAgentRequestId,
  parseAgentSessionId,
  parseAgentSessionDecisionRequest,
  parseAgentTurnId,
  type AgentCapabilities,
  type AgentCollaborationNode,
  type AgentIsoDateTime,
  type AgentRequest,
  type AgentSessionConfiguration,
  type AgentTurnId,
} from "@agen-ai/agent-protocol";

import {
  AgentProviderContractError,
  AgentProviderDelegatedOperationError,
  createAgentAuthenticationOutput,
  createAgentArtifactOutput,
  createAgentEventOutput,
  validateAgentProviderAdapter,
  type AgentProviderAdapter,
  type AgentProviderCreateSessionInput,
  type AgentProviderSessionInteractionContext,
  type AgentProviderOutput,
  type AgentProviderSession,
  type AgentProviderSteerTurnInput,
  type AgentTurnSteeringResult,
  type AgentSessionInteractionContext,
  type AgentSessionInteractionSupport,
  type AgentSessionInteractionTerminal,
  type AgentSessionInteraction,
  DEFAULT_AGENT_SESSION_INTERACTION_LIMITS,
} from "../src/index.js";
import { validateAgentGeneratedResourceForCapabilities } from "../src/interactionValidation.js";
import { createFakeAgentProvider } from "../src/testing/index.js";
import { ACKNOWLEDGEMENT_CHANNEL, collectDiagnostics } from "./fixtures/diagnostics.js";
import { deferred } from "./fixtures/hostBindings/harness.js";

const providerKey = parseAgentProviderKey("contract-fixture");
const capabilities: AgentCapabilities = parseAgentCapabilities({
  environment: { instance: { kind: "unsupported" as const }, session: { kind: "unsupported" as const } },
  protocolVersion: 14,
  providerKey,
  sessions: { create: true, resume: true, branch: { kind: "unsupported" } },
  turns: {
    structuredOutput: { kind: "unsupported" },
    interactionModes: ["default"],
    interrupt: false,
    steer: { kind: "unsupported" },
  },
  requests: {
    approval: { kind: "unsupported" },
    elicitation: { kind: "unsupported" },
  },
  context: {
    usage: { kind: "unsupported" },
    compaction: { kind: "unsupported" },
  },
  tokenUsage: { kind: "unsupported" },
  input: {
    contentReferences: { kind: "unsupported" as const }, text: true, images: { kind: "unsupported" } },
  output: {
    streaming: true,
    plans: false,
    fileChanges: "none",
    artifactKinds: [],
  },
  configuration: { kind: "managed" },
  operations: { kind: "unsupported" },
  managedContent: { kind: "unsupported" },
  integrations: { kind: "unsupported" },
  collaboration: { kind: "unsupported" },
  generatedResources: { kind: "unsupported" },
  authentication: { kind: "unsupported" },
  versionReporting: false,
});
const requestCapabilities: AgentCapabilities = parseAgentCapabilities({
  ...capabilities,
  requests: {
    approval: {
      kind: "supported", providerManagedRemembrance: false,
      modes: [{ persistence: "once", scopeKinds: ["exact_action"] }],
    },
    elicitation: { kind: "unsupported" },
  },
});
const steeringCapabilities: AgentCapabilities = parseAgentCapabilities({
  ...capabilities,
  turns: {
    structuredOutput: { kind: "unsupported" },
    interactionModes: ["default"],
    interrupt: false,
    steer: {
      kind: "supported",
      input: {
        contentReferences: { kind: "unsupported" as const }, text: true, images: { kind: "unsupported" } },
    },
  },
});
const authenticationCapabilities: AgentCapabilities = parseAgentCapabilities({
  ...capabilities,
  authentication: {
    kind: "supported",
    flows: ["device_code", "browser"],
  },
});
const sessionId = parseAgentSessionId("contract-session");
const configuration = {
  kind: "managed" as const,
  revision: parseAgentConfigurationRevisionId("contract-configuration"),
};

const allowOnceOptionId = parseAgentApprovalOptionId("approval:allow-once");
const denyOnceOptionId = parseAgentApprovalOptionId("approval:deny-once");

function approvalRequest(input: {
  readonly requestId: ReturnType<typeof parseAgentRequestId>;
  readonly itemId?: ReturnType<typeof parseAgentItemId>;
  readonly title?: string;
}): Extract<AgentRequest, { readonly requestKind: "approval" }> {
  return {
    requestKind: "approval",
    requestId: input.requestId,
    prompt: "Approve the operation?",
    subject: {
      kind: "other",
      title: input.title ?? "Pending operation",
      itemId: input.itemId ?? parseAgentItemId(`item:${input.requestId}`),
    },
    options: [
      {
        optionId: allowOnceOptionId,
        label: "Allow once",
        decision: "approved",
        consequence: { kind: 'scoped', persistence: "once", scope: { kind: "exact_action" } },
      },
      {
        optionId: denyOnceOptionId,
        label: "Deny",
        decision: "denied",
        consequence: { kind: 'scoped', persistence: "once", scope: { kind: "exact_action" } },
      },
    ],
  };
}

function allowOnceResolution(requestId: ReturnType<typeof parseAgentRequestId>) {
  return {
    requestKind: "approval" as const,
    requestId,
    disposition: "selected" as const,
    optionId: allowOnceOptionId,
  };
}

function eventBase(turnId: AgentTurnId, occurredAt: AgentIsoDateTime) {
  return { protocolVersion: 14 as const, sessionId, turnId, occurredAt };
}

function retryingOutput(turnId: AgentTurnId, occurredAt: AgentIsoDateTime) {
  return createAgentEventOutput({
    ...eventBase(turnId, occurredAt),
    type: "runtime.retrying",
    payload: {
      owner: "provider",
      error: {
        category: "overloaded",
        code: "provider_overloaded",
        message: "The provider is temporarily overloaded.",
        recovery: { kind: "retry" },
      },
    },
  });
}

function waitingForRequestOutputs(input: {
  readonly turnId: AgentTurnId;
  readonly request: AgentRequest;
  readonly occurredAt: AgentIsoDateTime;
}) {
  const correlationOutputs = input.request.requestKind !== "approval"
    ? []
    : input.request.subject.kind === "plan"
      ? [
          createAgentEventOutput({
            ...eventBase(input.turnId, input.occurredAt),
            type: "turn.plan.proposed",
            payload: {
              artifactId: input.request.subject.artifactId,
              requestId: input.request.requestId,
            },
          }),
        ]
      : [
          createAgentEventOutput({
            ...eventBase(input.turnId, input.occurredAt),
            type: "item.started",
            payload: {
              itemId: input.request.subject.itemId,
              itemKind: "unknown",
              status: "in_progress",
            },
          }),
        ];
  return [
    ...correlationOutputs,
    createAgentEventOutput({
      ...eventBase(input.turnId, input.occurredAt),
      type: "request.opened",
      payload: { request: input.request },
    }),
    createAgentEventOutput({
      ...eventBase(input.turnId, input.occurredAt),
      type: "turn.state_changed",
      payload: {
        state: "waiting_for_request",
        requestId: input.request.requestId,
      },
    }),
  ];
}

function completedTurnOutputs(
  turnId: AgentTurnId,
  occurredAt: AgentIsoDateTime,
) {
  return [
    createAgentEventOutput({
      ...eventBase(turnId, occurredAt),
      type: "turn.state_changed",
      payload: { state: "running" },
    }),
    createAgentEventOutput({
      ...eventBase(turnId, occurredAt),
      type: "turn.completed",
      payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
    }),
  ];
}

async function collectOutputs(
  outputs: AsyncIterable<AgentProviderOutput>,
): Promise<readonly AgentProviderOutput[]> {
  const collected: AgentProviderOutput[] = [];
  for await (const output of outputs) collected.push(output);
  return collected;
}

function session(
  overrides: Partial<AgentProviderSession> = {},
): AgentProviderSession {
  return {
    binding: { conversationId: "contract-conversation" as never },
    startTurn: fixtureTurn(async function* (input) {
      yield createAgentEventOutput({
        protocolVersion: 14,
        type: "turn.started",
        sessionId,
        turnId: input.turnId,
        occurredAt: "2026-08-04T00:00:00.000Z",
        payload: {},
      });
      yield createAgentEventOutput({
        protocolVersion: 14,
        type: "turn.completed",
        sessionId,
        turnId: input.turnId,
        occurredAt: "2026-08-04T00:00:00.000Z",
        payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
      });
    }, async function* () {}),

    interruption: { kind: "unsupported" },
    steering: { kind: "unsupported" },
    configuration: { kind: "managed" },
    operations: { kind: "unsupported" },
    managedContent: { kind: "unsupported" },
    environment: { kind: "unsupported" },
    collaboration: { kind: "unsupported" },
    generatedResources: { kind: "unsupported" },
    close: async () => undefined,
    ...overrides,
  };
}

function adapter(
  createSession: AgentProviderAdapter["createSession"],
): AgentProviderAdapter {
  return {
    createSession,
    resumption: {
      kind: "supported",
      resumeSession: (input) => session({ binding: input.binding }),
    },
    branching: { kind: "unsupported" },
    authentication: { kind: "unsupported" },
  };
}

test("session interaction support and context validation reject before provider entry", async (t) => {
  const support: AgentSessionInteractionSupport = { kind: "supported", mappings: [{ openingOperation: "create", requestKind: "decision" }, { openingOperation: "resume", requestKind: "decision" }], producerOwnership: "exclusive", humanWait: ["bounded"] };
  let entries = 0;
  const native = adapter((input) => {
    entries += 1;
    const candidate = session();
    input.onBindingCreated(candidate.binding);
    return candidate;
  });
  const input = { sessionId, workingDirectory: "/host/session", configuration, onBindingCreated() {} };
  const invalidSupport: readonly unknown[] = [
    { kind: "unsupported", requestKinds: [] },
    { ...support, producerOwnership: "shared" }, { ...support, openingOperations: [] },
    { ...support, openingOperations: ["resume", "create"] }, { ...support, openingOperations: ["create", "create"] },
    { ...support, openingOperations: ["branch"] }, { ...support, requestKinds: ["decision", "form"] },
    { ...support, extra: true },
  ];
  for (const declaration of invalidSupport) await t.test("invalid support", () => {
    assert.throws(() => validateAgentProviderAdapter(capabilities,
      { ...native, sessionInteractions: declaration as AgentSessionInteractionSupport }),
    (error: unknown) => error instanceof AgentProviderContractError && error.code === "invalid_session_interaction");
  });
  const unsupported = validateAgentProviderAdapter(capabilities, native);
  assert.deepEqual(unsupported.sessionInteractions, { kind: "unsupported" });
  await assert.rejects(async () => unsupported.createSession({ ...input, interactions: { onRequest() {} } }),
    (error: unknown) => error instanceof AgentProviderContractError && error.code === "session_interactions_unsupported");
  const validated = validateAgentProviderAdapter(capabilities, { ...native, sessionInteractions: support });
  const invalidContexts: readonly unknown[] = [
    null, {}, { onRequest: 1 }, { onRequest() {}, extra: true },
    { onRequest() {}, limits: { extra: 1 } }, { onRequest() {}, limits: { maxRetainedRequests: 0 } },
    { onRequest() {}, limits: { maxRetainedRequests: 33 } }, { onRequest() {}, limits: { maxRetainedBytes: 65_535 } },
    { onRequest() {}, limits: { requestTimeoutMs: Infinity } }, { onRequest() {}, limits: { responseTimeoutMs: 1.5 } },
    { onRequest() {}, limits: { cleanupTimeoutMs: 120_001 } },
  ];
  for (const context of invalidContexts) await t.test("invalid context", async () => {
    await assert.rejects(async () => validated.createSession({ ...input, interactions: context as AgentSessionInteractionContext }),
      (error: unknown) => error instanceof AgentProviderContractError && error.code === "invalid_session_interaction");
  });
  assert.equal(entries, 0);
});

test("session interaction opening forwards a frozen handler and complete limit snapshot", async () => {
  const limits = { maxRetainedRequests: 3 };
  const context: AgentSessionInteractionContext = { onRequest() { throw new Error("Should not be called without an offer."); }, limits };
  let captured: AgentProviderSessionInteractionContext | undefined;
  const native = adapter((input) => {
    captured = input.interactions;
    const candidate = session();
    input.onBindingCreated(candidate.binding);
    return candidate;
  });
  const validated = validateAgentProviderAdapter(capabilities, { ...native, sessionInteractions: {
    kind: "supported", mappings: [{ openingOperation: "create", requestKind: "decision" }], producerOwnership: "exclusive", humanWait: ["bounded"],
  } });
  const opening = validated.createSession({ sessionId, workingDirectory: "/host/session", configuration,
    onBindingCreated() {}, interactions: context });
  limits.maxRetainedRequests = 32;
  const opened = await opening;
  assert.ok(captured);
  assert.notEqual(captured.onRequest, context.onRequest);
  assert.deepEqual(captured.limits, { ...DEFAULT_AGENT_SESSION_INTERACTION_LIMITS, maxRetainedRequests: 3 });
  assert.equal(Object.isFrozen(captured), true);
  assert.equal(Object.isFrozen(captured.limits), true);
  await opened.close({ reason: "idle" });
});

test("uncertain interaction delivery before publication aborts opening and closes its late candidate", async () => {
  const aborted = deferred<void>();
  const publish = deferred<AgentProviderSession>();
  const terminal = deferred<AgentSessionInteractionTerminal>();
  const error = { category: "unknown" as const, code: "native_delivery_uncertain", message: "Native answer acceptance is uncertain.",
    recovery: { kind: "unknown" as const } };
  let closes = 0;
  let answers = 0;
  const candidate = session({ async close() { closes += 1; } });
  const native = adapter((input) => {
    input.onBindingCreated(candidate.binding);
    assert.ok(input.signal);
    input.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    assert.ok(input.interactions);
    const callback = input.interactions.onRequest({
      kind: "direct", request: parseAgentSessionDecisionRequest({ kind: "decision", requestId: "early-uncertain", sessionId: input.sessionId,
        title: "Workspace configuration", target: { kind: "workspace", path: "/host/session" },
        expiresAt: new Date(Date.now() + 60_000).toISOString(), choices: [{ choiceId: "leave-gated", label: "Leave gated",
          description: "Keep workspace configuration gated.", consequence: { kind: "decline", configuration: "remains_gated" } }] }),
      signal: new AbortController().signal, terminal: terminal.promise,
      async respond() { answers += 1; terminal.resolve({ kind: "delivery_uncertain", error }); return { status: "delivery_uncertain", error }; },
    });
    void Promise.resolve(callback).catch(() => {});
    return publish.promise;
  });
  const validated = validateAgentProviderAdapter(capabilities, { ...native, sessionInteractions: {
    kind: "supported", mappings: [{ openingOperation: "create", requestKind: "decision" }], producerOwnership: "exclusive", humanWait: ["bounded"],
  } });
  const opening = validated.createSession({ sessionId, workingDirectory: "/host/session", configuration, onBindingCreated() {},
    interactions: { async onRequest(handle) {
      assert.equal(handle.request.kind, "decision");
      if (handle.request.kind !== "decision") throw new Error("Expected decision fixture.");
      assert.equal((await handle.respond({ kind: "decision", choiceId: handle.request.choices[0].choiceId })).status, "delivery_uncertain");
    } } });
  const rejected = assert.rejects(Promise.resolve(opening),
    (failure: unknown) => failure instanceof AgentProviderContractError && failure.code === "session_unusable");
  await aborted.promise;
  assert.equal(closes, 0);
  publish.resolve(candidate);
  await rejected;
  assert.equal(closes, 1);
  assert.equal(answers, 1);
});

test("an uncertainty fence makes a sibling unavailable without claiming native retirement or closing the producer", async () => {
  const terminals = [deferred<AgentSessionInteractionTerminal>(), deferred<AgentSessionInteractionTerminal>()];
  const signals = [new AbortController(), new AbortController()];
  const handles: AgentSessionInteraction[] = [];
  const error = { category: "unknown" as const, code: "native_delivery_uncertain", message: "Native answer acceptance is uncertain.",
    recovery: { kind: "unknown" as const } };
  let closes = 0;
  let siblingAnswers = 0;
  let siblingNativeTerminalSettled = false;
  void terminals[1]!.promise.then(() => { siblingNativeTerminalSettled = true; });
  const candidate = session({ async close() {
    closes += 1;
    for (const [index, terminal] of terminals.entries()) {
      terminal.resolve({ kind: "session_closed" });
      signals[index]!.abort();
    }
  } });
  const native = adapter((input) => {
    input.onBindingCreated(candidate.binding);
    assert.ok(input.interactions);
    for (const [index, terminal] of terminals.entries()) {
      const callback = input.interactions.onRequest({
        kind: "direct", request: parseAgentSessionDecisionRequest({ kind: "decision", requestId: `sibling-decision:${index}`, sessionId: input.sessionId,
          title: "Workspace configuration", target: { kind: "workspace", path: "/host/session" },
          expiresAt: new Date(Date.now() + 60_000).toISOString(), choices: [{ choiceId: "leave-gated", label: "Leave gated",
            description: "Keep workspace configuration gated.", consequence: { kind: "decline", configuration: "remains_gated" } }] }),
        signal: signals[index]!.signal, terminal: terminal.promise,
        async respond() {
          if (index !== 0) siblingAnswers += 1;
          terminal.resolve({ kind: "delivery_uncertain", error });
          return { status: "delivery_uncertain", error };
        },
      });
      void Promise.resolve(callback).catch(() => {});
    }
    return candidate;
  });
  const validated = validateAgentProviderAdapter(capabilities, { ...native, sessionInteractions: {
    kind: "supported", mappings: [{ openingOperation: "create", requestKind: "decision" }], producerOwnership: "exclusive", humanWait: ["bounded"],
  } });
  const opened = await validated.createSession({ sessionId, workingDirectory: "/host/session", configuration, onBindingCreated() {},
    interactions: { limits: { responseTimeoutMs: 1_000 }, onRequest(handle) { handles.push(handle); } } });
  const first = handles[0]!; const second = handles[1]!;
  if (first.request.kind !== "decision" || second.request.kind !== "decision") throw new Error("Expected decision fixtures.");
  assert.equal((await first.respond({ kind: "decision", choiceId: first.request.choices[0].choiceId })).status, "delivery_uncertain");
  const refused = await second.respond({ kind: "decision", choiceId: second.request.choices[0].choiceId });
  assert.equal(refused.status, "rejected");
  if (refused.status === "rejected") assert.equal(refused.requestState, "unavailable");
  assert.equal(handles[1]!.signal.aborted, true);
  await delay(1_100);
  assert.deepEqual([closes, siblingAnswers, signals[1]!.signal.aborted, siblingNativeTerminalSettled], [0, 0, false, false]);
  await opened.close({ reason: "idle" });
  assert.deepEqual([closes, siblingAnswers, signals[1]!.signal.aborted, siblingNativeTerminalSettled], [1, 0, true, true]);
});

test("adapter validation rejects C1 controls in working directories", async () => {
  let delegated = false;
  const validated = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      delegated = true;
      const opened = session();
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );

  await assert.rejects(
    async () =>
      validated.createSession({
        sessionId,
        workingDirectory: "/host/session\u0085directory",
        configuration,
        onBindingCreated: () => undefined,
      }),
    TypeError,
  );
  assert.equal(delegated, false);
});

test("managed configuration rejects selected state before provider delegation", async () => {
  let delegated = false;
  const validated = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      delegated = true;
      const opened = session();
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );

  await assert.rejects(
    async () =>
      validated.createSession({
        sessionId,
        workingDirectory: "/host/session",
        configuration: {
          kind: "selected",
          revision: parseAgentConfigurationRevisionId("managed-values"),
          catalogRevision: 1,
          selections: [{
            key: "model",
            fieldRevision: 1,
            value: {
              fieldKind: "single_select",
              optionId: "provider-model",
            },
          }],
        },
        onBindingCreated: () => undefined,
      }),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "configuration_key_unsupported",
  );
  assert.equal(delegated, false);
});

test("selectable configuration kinds and catalog selections are enforced before delegation", async () => {
  const fake = createFakeAgentProvider();
  const instance = await fake.driver.materialize(fake.definition);
  const selectableCapabilities = parseAgentCapabilities({
    ...instance.capabilities,
    configuration: {
      kind: "selectable",
      fieldKinds: ["single_select"],
      maxFields: 2,
    },
  });
  const validated = validateAgentProviderAdapter(
    selectableCapabilities,
    instance.adapter,
  );
  const unsupportedConfigurations: readonly {
    readonly code:
      | "configuration_key_unsupported"
      | "configuration_value_unsupported";
    readonly configuration: AgentSessionConfiguration;
  }[] = [
    {
      code: "configuration_key_unsupported" as const,
      configuration: {
        kind: "managed",
        revision: parseAgentConfigurationRevisionId("unknown-key"),
      },
    },
    {
      code: "configuration_value_unsupported" as const,
      configuration: {
        kind: "selected",
        revision: parseAgentConfigurationRevisionId("non-string-option"),
        catalogRevision: 1,
        selections: [{
          key: "temperature",
          fieldRevision: 1,
          value: { fieldKind: "bounded_integer", value: 42 },
        }],
      },
    },
  ];
  const assertUnsupported = (
    operation: () => unknown,
    code: "configuration_key_unsupported" | "configuration_value_unsupported",
  ) =>
    assert.rejects(
      async () => operation(),
      (error: unknown) =>
        error instanceof AgentProviderContractError && error.code === code,
    );

  for (const unsupported of unsupportedConfigurations) {
    await assertUnsupported(
      () =>
        validated.createSession({
          sessionId,
          workingDirectory: "/host/session",
          configuration: unsupported.configuration,
          onBindingCreated: () => undefined,
        }),
      unsupported.code,
    );
  }
  const { resumption } = validated;
  assert.equal(resumption.kind, "supported");
  if (resumption.kind !== "supported") return;
  await assertUnsupported(
    () =>
      resumption.resumeSession({
        sessionId,
        workingDirectory: "/host/session",
        binding: {
          conversationId: parseAgentProviderConversationId(
            "contract-conversation",
          ),
        },
        configuration: unsupportedConfigurations[0]!.configuration,
      }),
    "configuration_key_unsupported",
  );
  const { branching } = validated;
  assert.equal(branching.kind, "through_turn");
  if (branching.kind !== "through_turn") return;
  await assertUnsupported(
    () =>
      branching.branchSession({
        sessionId,
        workingDirectory: "/host/session",
        source: {
          sessionId: parseAgentSessionId("contract-source-session"),
          binding: {
            conversationId: parseAgentProviderConversationId(
              "contract-conversation",
            ),
            historyAnchor: parseAgentProviderHistoryAnchor(
              "contract-source-anchor",
            ),
          },
          throughTurn: {
            turnId: parseAgentTurnId("contract-source-turn"),
            historyAnchor: parseAgentProviderHistoryAnchor(
              "contract-source-anchor",
            ),
          },
        },
        configuration: unsupportedConfigurations[0]!.configuration,
        onBindingCreated: () => undefined,
      }),
    "configuration_key_unsupported",
  );
  const unopenedSnapshot = fake.snapshot();
  assert.deepEqual(
    {
      created: unopenedSnapshot.createdSessionIds,
      resumed: unopenedSnapshot.resumedSessionIds,
      branched: unopenedSnapshot.branchedSessionIds,
    },
    {
      created: [],
      resumed: [],
      branched: [],
    },
  );

  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration: {
      kind: "selected",
      revision: parseAgentConfigurationRevisionId("supported-configuration"),
      catalogRevision: 1,
      selections: [{
        key: "model",
        fieldRevision: 1,
        value: { fieldKind: "single_select", optionId: "fake-model" },
      }],
    },
    onBindingCreated: () => undefined,
  });
  const { configuration: configurationControl } = opened;
  assert.equal(configurationControl.kind, "selectable");
  if (configurationControl.kind !== "selectable") return;
  await assertUnsupported(
    () =>
      configurationControl.applyConfigurationSelection({
        selection: {
          key: "permission_mode",
          expectedCatalogRevision: 1,
          expectedFieldRevision: 1,
          value: {
            fieldKind: "single_select",
            optionId: "workspace-write",
          },
        },
      }),
    "configuration_value_unsupported",
  );
  assert.deepEqual(fake.snapshot().createdSessionIds, [sessionId]);
  assert.deepEqual(fake.snapshot().configurationRevisions, []);
  await opened.close({ reason: "idle" });
  await instance.dispose();
});

test("a failed observer of a reported execution start is the application's, and the provider's selection completes", async (t) => {
  const fake = createFakeAgentProvider({ providerKey: "selection-observer-failure" });
  const instance = await fake.driver.materialize(fake.definition);
  t.after(async () => { await instance.dispose(); });
  const validated = validateAgentProviderAdapter(
    instance.capabilities,
    instance.adapter,
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration: {
      kind: "selected",
      revision: parseAgentConfigurationRevisionId("observer-failure"),
      catalogRevision: 1,
      selections: [{
        key: "model",
        fieldRevision: 1,
        value: { fieldKind: "single_select", optionId: "fake-model" },
      }],
    },
    onBindingCreated: () => undefined,
  });
  const configurationControl = opened.configuration;
  const selection = {
    key: "model",
    expectedCatalogRevision: 1,
    expectedFieldRevision: 1,
    value: { fieldKind: "single_select" as const, optionId: "fake-model-2" },
  };
  const observerFailure = new Error("durable execution-start receipt failed");
  const diagnostics = collectDiagnostics(ACKNOWLEDGEMENT_CHANNEL);
  t.after(() => { diagnostics.stop(); });
  const expected = { code: "sync_acknowledgement_threw", observer: "onProviderExecutionStarted", providerKey: fake.definition.providerKey };

  try {
    assert.equal(configurationControl.kind, "selectable");
    // The provider's start report committed the start before the observer ran; its throw never reaches the provider.
    assert.deepEqual(
      await configurationControl.applyConfigurationSelection({
        selection,
        onProviderExecutionStarted: () => {
          throw observerFailure;
        },
      }),
      { status: "completed", outputs: [] },
    );
    assert.deepEqual(fake.snapshot().configurationRevisions, ["1:model"]);
    await diagnostics.waitFor(expected);

    assert.deepEqual(
      await configurationControl.applyConfigurationSelection({ selection }),
      { status: "completed", outputs: [] },
    );
    assert.deepEqual(fake.snapshot().configurationRevisions, ["1:model", "1:model"]);
  } finally {
    await opened.close({ reason: "idle" });
  }
  await diagnostics.drainQueuedDelivery();
  assert.deepEqual(diagnostics.messages, [expected]);
});

test("adapter validation requires the binding callback exactly once", async () => {
  let rejectedCloseCount = 0;
  const missing = validateAgentProviderAdapter(
    capabilities,
    adapter(() =>
      session({
        close: async () => {
          rejectedCloseCount += 1;
        },
      }),
    ),
  );
  await assert.rejects(
    async () =>
      missing.createSession({
        sessionId,
        workingDirectory: "/host/session",
        configuration,
        onBindingCreated: () => undefined,
      }),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "binding_callback_missing",
  );
  assert.equal(rejectedCloseCount, 1);

  const repeated = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      const binding = { conversationId: "contract-conversation" as never };
      input.onBindingCreated(binding);
      input.onBindingCreated(binding);
      return session({ binding });
    }),
  );
  await assert.rejects(
    async () =>
      repeated.createSession({
        sessionId,
        workingDirectory: "/host/session",
        configuration,
        onBindingCreated: () => undefined,
      }),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "binding_callback_repeated",
  );
});

test("resume validation closes a provider session with a mismatched binding", async () => {
  let rejectedCloseCount = 0;
  const validated = validateAgentProviderAdapter(capabilities, {
    ...adapter(() => session()),
    resumption: {
      kind: "supported",
      resumeSession: () =>
        session({
          binding: { conversationId: "another-conversation" as never },
          close: async () => {
            rejectedCloseCount += 1;
          },
        }),
    },
  });
  assert.equal(validated.resumption.kind, "supported");
  if (validated.resumption.kind !== "supported") return;
  const resumption = validated.resumption;

  await assert.rejects(
    async () =>
      resumption.resumeSession({
        sessionId,
        workingDirectory: "/host/session",
        configuration,
        binding: { conversationId: "expected-conversation" as never },
      }),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "resume_binding_mismatch",
  );
  assert.equal(rejectedCloseCount, 1);
});

test("capability declarations must match callable adapter and session ports", async () => {
  assert.throws(
    () =>
      validateAgentProviderAdapter(capabilities, {
        ...adapter(() => session()),
        authentication: {
          kind: "supported",
          start: async function* () {
            // No output is needed for capability validation.
          },
          cancel: async () => ({ status: "completed" }),
        },
      }),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "capability_port_mismatch",
  );

  assert.throws(
    () =>
      validateAgentProviderAdapter(
        authenticationCapabilities,
        adapter(() => session()),
      ),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "capability_port_mismatch",
  );

  assert.throws(
    () =>
      validateAgentProviderAdapter(capabilities, {
        ...adapter(() => session()),
        branching: {
          kind: "through_turn",
          branchSession: () => session(),
        },
      }),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "capability_port_mismatch",
  );

  const validated = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      const opened = session({
        interruption: {
          kind: "supported",
          interruptTurn: async () => ({ status: "completed" }),
        },
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  await assert.rejects(
    async () =>
      validated.createSession({
        sessionId,
        workingDirectory: "/host/session",
        configuration,
        onBindingCreated: () => undefined,
      }),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "capability_port_mismatch",
  );

  for (const [declaredCapabilities, steering] of [
    [
      capabilities,
      {
        kind: "supported" as const,
        steerTurn: async () => ({ status: "delivered" as const }),
      },
    ],
    [steeringCapabilities, { kind: "unsupported" as const }],
  ] as const) {
    const mismatched = validateAgentProviderAdapter(
      declaredCapabilities,
      adapter((input) => {
        const opened = session({ steering });
        input.onBindingCreated(opened.binding);
        return opened;
      }),
    );
    await assert.rejects(
      async () =>
        mismatched.createSession({
          sessionId,
          workingDirectory: "/host/session",
          configuration,
          onBindingCreated: () => undefined,
        }),
      (error: unknown) =>
      error instanceof AgentProviderContractError &&
        error.code === "capability_port_mismatch",
    );
  }

  const hiddenUnsupportedPort = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      const opened = session({
        operations: {
          kind: "unsupported",
          invokeOperation: async () => ({
            invocationId: "invocation:hidden",
            status: "completed",
          }),
        } as never,
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  await assert.rejects(
    async () => hiddenUnsupportedPort.createSession({
        sessionId,
        workingDirectory: "/host/session",
        configuration,
        onBindingCreated: () => undefined,
      }),
    (error: unknown) =>
      error instanceof AgentProviderContractError
      && error.code === "capability_port_mismatch",
  );

  const extraSessionSurface = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      const opened = {
        ...session(),
        nativeCommands: async () => [],
      } as unknown as AgentProviderSession;
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  await assert.rejects(
    async () => extraSessionSurface.createSession({
        sessionId,
        workingDirectory: "/host/session",
        configuration,
        onBindingCreated: () => undefined,
      }),
    (error: unknown) =>
      error instanceof AgentProviderContractError
      && error.code === "invalid_session",
  );

  const fake = createFakeAgentProvider();
  const instance = await fake.driver.materialize(fake.definition);
  const supportedPortDowngrades: readonly Partial<AgentProviderSession>[] = [
    { configuration: { kind: "managed" } },
    { operations: { kind: "unsupported" } },
    { managedContent: { kind: "unsupported" } },
    { environment: { kind: "unsupported" } },
    { collaboration: { kind: "unsupported" } },
    { generatedResources: { kind: "unsupported" } },
  ];
  for (const downgrade of supportedPortDowngrades) {
    const candidate = validateAgentProviderAdapter(instance.capabilities, {
      ...instance.adapter,
      createSession: async (input: AgentProviderCreateSessionInput) => ({
        ...await instance.adapter.createSession(input),
        ...downgrade,
      }),
    });
    await assert.rejects(
      async () => candidate.createSession({
          sessionId,
          workingDirectory: "/host/session",
          configuration: {
            kind: "selected",
            revision: parseAgentConfigurationRevisionId("supported-ports"),
            catalogRevision: 1,
            selections: [{
              key: "model",
              fieldRevision: 1,
              value: { fieldKind: "single_select", optionId: "fake-model" },
            }],
          },
          onBindingCreated: () => undefined,
        }),
      (error: unknown) =>
        error instanceof AgentProviderContractError
        && error.code === "capability_port_mismatch",
    );
  }
  await instance.dispose();
});

test("provider output cannot exceed declared event, item, artifact, or request capabilities", async () => {
  const occurredAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const finalDiffCapabilities = parseAgentCapabilities({
    ...capabilities,
    output: { ...capabilities.output, fileChanges: "final_diff" },
  });
  const boundaryCases: readonly {
    readonly name: string;
    readonly capabilities: AgentCapabilities;
    readonly output: (turnId: AgentTurnId) => AgentProviderOutput;
  }[] = [
    {
      name: "streaming",
      capabilities: parseAgentCapabilities({
        ...capabilities,
        output: { ...capabilities.output, streaming: false },
      }),
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "content.delta",
          payload: {
            itemId: parseAgentItemId("contract-item"),
            streamKind: "assistant_text",
            delta: "Undeclared stream output.",
          },
        }),
    },
    {
      name: "plan",
      capabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "turn.plan.updated",
          payload: {
            steps: [
              {
                stepId: "contract-step",
                text: "Undeclared plan output.",
                status: "in_progress",
              },
            ],
          },
        }),
    },
    {
      name: "plan_item",
      capabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "item.completed",
          payload: {
            itemId: parseAgentItemId("contract-plan-item"),
            itemKind: "plan",
            status: "completed",
          },
        }),
    },
    {
      name: "plan_stream",
      capabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "content.delta",
          payload: {
            itemId: parseAgentItemId("contract-plan-stream"),
            streamKind: "plan_text",
            delta: "Undeclared plan stream.",
          },
        }),
    },
    {
      name: "file_change",
      capabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "turn.diff.updated",
          payload: {
            summary: "Undeclared file change.",
            fileCount: 1,
            byteSize: 32,
          },
        }),
    },
    {
      name: "structured_file_change_item",
      capabilities: finalDiffCapabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "item.completed",
          payload: {
            itemId: parseAgentItemId("contract-file-change-item"),
            itemKind: "file_change",
            status: "completed",
            details: {
              changes: [{ path: "src/contract.ts", changeKind: "modified" }],
            },
          },
        }),
    },
    {
      name: "structured_file_change_stream",
      capabilities: finalDiffCapabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "content.delta",
          payload: {
            itemId: parseAgentItemId("contract-file-change-stream"),
            streamKind: "file_change_output",
            delta: "Undeclared structured file-change stream.",
          },
        }),
    },
    {
      name: "subagent_item_started",
      capabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "item.started",
          payload: {
            itemId: parseAgentItemId("contract-subagent-started"),
            itemKind: "collaboration_tool_call",
            status: "in_progress",
          },
        }),
    },
    {
      name: "subagent_item_updated",
      capabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "item.updated",
          payload: {
            itemId: parseAgentItemId("contract-subagent-updated"),
            itemKind: "collaboration_tool_call",
            status: "in_progress",
          },
        }),
    },
    {
      name: "subagent_item_completed",
      capabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "item.completed",
          payload: {
            itemId: parseAgentItemId("contract-subagent-completed"),
            itemKind: "collaboration_tool_call",
            status: "completed",
          },
        }),
    },
    {
      name: "artifact_kind",
      capabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "artifact.referenced",
          payload: {
            artifact: {
              artifactId: parseAgentArtifactId("contract-artifact"),
              kind: "diff",
              displayName: "contract.diff",
            },
          },
        }),
    },
    {
      name: "artifact_candidate_kind",
      capabilities,
      output: () =>
        createAgentArtifactOutput({
          descriptor: {
            artifactId: parseAgentArtifactId("contract-artifact-candidate"),
            kind: "diff",
            displayName: "contract.diff",
          },
          source: { kind: "bytes", bytes: new Uint8Array([1]) },
          delivery: "best_effort",
        }),
    },
    {
      name: "approval_request",
      capabilities,
      output: (turnId) =>
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "request.opened",
          payload: {
            request: approvalRequest({
              requestId: parseAgentRequestId("contract-output-approval"),
              title: "Undeclared approval",
            }),
          },
        }),
    },
  ];

  for (const boundaryCase of boundaryCases) {
    const validated = validateAgentProviderAdapter(
      boundaryCase.capabilities,
      adapter((input) => {
        const opened = session({
          startTurn: fixtureTurn(async function* (turnInput) {
            yield createAgentEventOutput({
              ...eventBase(turnInput.turnId, occurredAt),
              type: "turn.started",
              payload: {},
            });
            yield boundaryCase.output(turnInput.turnId);
          }),
        });
        input.onBindingCreated(opened.binding);
        return opened;
      }),
    );
    const opened = await validated.createSession({
      sessionId,
      workingDirectory: "/host/session",
      configuration,
      onBindingCreated: () => undefined,
    });

    await assert.rejects(
      async () => (collectOutputs(
        opened.startTurn({
          turnId: parseAgentTurnId(`contract-output-${boundaryCase.name}`),
          interactionMode: "default",
          parts: [{ type: "text", text: "Exercise output validation." }],
        }).outputs,
      )),
      (error: unknown) =>
        error instanceof AgentProviderContractError &&
        error.code === "output_capability_mismatch",
      boundaryCase.name,
    );
    await opened.close({ reason: "contract_rejected" });
  }
});

test("native MCP tool items do not require Workspaces-managed integrations", async () => {
  assert.equal(capabilities.integrations.kind, "unsupported");
  const occurredAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const itemId = parseAgentItemId("contract-native-mcp");
  const validated = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* (turnInput) {
          const base = eventBase(turnInput.turnId, occurredAt);
          yield createAgentEventOutput({ ...base, type: "turn.started", payload: {} });
          for (const [type, status] of [["item.started", "in_progress"], ["item.updated", "in_progress"], ["item.completed", "completed"]] as const) {
            yield createAgentEventOutput({
              ...base,
              type,
              payload: { itemId, itemKind: "mcp_tool_call", status, details: { serverName: "docs", toolName: "search" } },
            });
          }
          yield createAgentEventOutput({
            ...base,
            type: "turn.completed",
            payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
          });
        }),
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const outputs = await collectOutputs(opened.startTurn({
    turnId: parseAgentTurnId("contract-native-mcp-turn"),
    interactionMode: "default",
    parts: [{ type: "text", text: "Call a native MCP tool." }],
  }).outputs);
  assert.deepEqual(
    outputs.flatMap((output) => output.kind === "event" && output.event.type.startsWith("item.")
      ? [[output.event.type, "itemKind" in output.event.payload ? output.event.payload.itemKind : undefined]]
      : []),
    [["item.started", "mcp_tool_call"], ["item.updated", "mcp_tool_call"], ["item.completed", "mcp_tool_call"]],
  );
  await opened.close({ reason: "idle" });
});

test("generated-resource inspection returns only exact owned artifact candidates", async () => {
  const resourceCapabilities = parseAgentCapabilities({
    ...capabilities,
    generatedResources: {
      kind: "supported",
      resourceKinds: ["image"],
      maxResourcesPerTurn: 1,
      maxBytesPerResource: 1_024,
    },
  });
  const resourceId = parseAgentGeneratedResourceId("resource:owned-preview");
  const artifactId = parseAgentArtifactId("artifact:owned-preview");
  const bytes = new Uint8Array([1, 2, 3]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let inspectionCount = 0;
  const validated = validateAgentProviderAdapter(
    resourceCapabilities,
    adapter((input) => {
      const opened = session({
        generatedResources: {
          kind: "supported",
          getGeneratedResource: async () => {
            inspectionCount += 1;
            const displayName = inspectionCount === 1
              ? "Generated preview"
              : "Mutated terminal preview";
            return {
              descriptor: {
                resourceId,
                kind: "image",
                status: "available",
                displayName,
                producer: { kind: "session", sessionId },
                artifactId,
                mediaType: "image/png",
                byteSize: bytes.byteLength,
                sha256,
                widthPixels: 1,
                heightPixels: 1,
                createdAt: "2026-08-04T00:00:00.000Z" as never,
              },
              candidate: {
                descriptor: {
                  artifactId,
                  kind: "image",
                  displayName,
                  mediaType: "image/png",
                  byteSize: bytes.byteLength,
                  digest: { algorithm: "sha256", value: sha256 },
                },
                source: { kind: "bytes", bytes },
                delivery: "required_before_reference",
              },
            };
          },
        },
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  assert.equal(opened.generatedResources.kind, "supported");
  if (opened.generatedResources.kind !== "supported") return;
  const generatedResources = opened.generatedResources;

  const inspection = await generatedResources.getGeneratedResource({ resourceId });
  assert.equal(inspection.descriptor.resourceId, resourceId);
  assert.equal(inspection.candidate?.delivery, "required_before_reference");
  assert.deepEqual(
    inspection.candidate?.source.kind === "bytes"
      ? [...inspection.candidate.source.bytes]
      : null,
    [...bytes],
  );
  await assert.rejects(
    async () => generatedResources.getGeneratedResource({ resourceId }),
    (error: unknown) =>
      error instanceof AgentProviderContractError
      && error.code === "output_resource_mismatch",
  );
  await opened.close({ reason: "contract_rejected" });
});

test("generated-resource lifecycle admits stable expiration from settled states", () => {
  const resourceCapabilities = parseAgentCapabilities({
    ...capabilities,
    generatedResources: {
      kind: "supported",
      resourceKinds: ["image"],
      maxResourcesPerTurn: 1,
      maxBytesPerResource: 1_024,
    },
  });
  const createdAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const expiresAt = parseAgentIsoDateTime("2026-08-04T00:05:00.000Z");

  for (const previousStatus of ["available", "unavailable"] as const) {
    const resourceId = parseAgentGeneratedResourceId(
      `resource:expires-from-${previousStatus}`,
    );
    const identity = {
      resourceId,
      kind: "image" as const,
      displayName: "Generated preview",
      producer: { kind: "session" as const, sessionId },
      createdAt,
    };
    const previous = parseAgentGeneratedResourceDescriptor(
      previousStatus === "available"
        ? {
            ...identity,
            status: previousStatus,
            artifactId: parseAgentArtifactId(`artifact:${previousStatus}`),
            mediaType: "image/png",
            byteSize: 3,
            sha256: "0".repeat(64),
            widthPixels: 1,
            heightPixels: 1,
          }
        : {
            ...identity,
            status: previousStatus,
            error: {
              category: "unknown",
              code: "generation_failed",
              message: "The preview could not be generated.",
              recovery: { kind: "unknown" },
            },
          },
    );
    const expired = parseAgentGeneratedResourceDescriptor({
      ...identity,
      status: "expired",
      expiresAt,
    });

    assert.deepEqual(
      validateAgentGeneratedResourceForCapabilities({
        capabilities: resourceCapabilities,
        candidate: expired,
        expectedResourceId: resourceId,
        previous,
      }),
      expired,
    );
    assert.throws(
      () => validateAgentGeneratedResourceForCapabilities({
        capabilities: resourceCapabilities,
        candidate: { ...expired, summary: "Changed after expiry." },
        expectedResourceId: resourceId,
        previous: expired,
      }),
      (error: unknown) =>
        error instanceof AgentProviderContractError
        && error.code === "output_resource_mismatch",
    );
  }
});

test("generated-resource inspection rejects missing and mismatched candidates", async () => {
  const resourceCapabilities = parseAgentCapabilities({
    ...capabilities,
    generatedResources: {
      kind: "supported",
      resourceKinds: ["image"],
      maxResourcesPerTurn: 2,
      maxBytesPerResource: 1_024,
    },
  });
  const bytes = new Uint8Array([1, 2, 3]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const scenarios = [
    {
      name: "available without candidate",
      resourceId: parseAgentGeneratedResourceId("resource:missing-candidate"),
      inspection: {
        descriptor: {
          resourceId: parseAgentGeneratedResourceId("resource:missing-candidate"),
          kind: "image" as const,
          status: "available" as const,
          displayName: "Generated preview",
          producer: { kind: "session" as const, sessionId },
          artifactId: parseAgentArtifactId("artifact:missing-candidate"),
          mediaType: "image/png",
          byteSize: bytes.byteLength,
          sha256,
          widthPixels: 1,
          heightPixels: 1,
          createdAt: "2026-08-04T00:00:00.000Z" as never,
        },
      },
    },
    {
      name: "candidate metadata mismatch",
      resourceId: parseAgentGeneratedResourceId("resource:mismatched-candidate"),
      inspection: {
        descriptor: {
          resourceId: parseAgentGeneratedResourceId("resource:mismatched-candidate"),
          kind: "image" as const,
          status: "available" as const,
          displayName: "Generated preview",
          producer: { kind: "session" as const, sessionId },
          artifactId: parseAgentArtifactId("artifact:mismatched-candidate"),
          mediaType: "image/png",
          byteSize: bytes.byteLength,
          sha256,
          widthPixels: 1,
          heightPixels: 1,
          createdAt: "2026-08-04T00:00:00.000Z" as never,
        },
        candidate: {
          descriptor: {
            artifactId: parseAgentArtifactId("artifact:mismatched-candidate"),
            kind: "image" as const,
            displayName: "Different preview",
            mediaType: "image/png",
            byteSize: bytes.byteLength,
            digest: { algorithm: "sha256" as const, value: sha256 },
          },
          source: { kind: "bytes" as const, bytes },
          delivery: "required_before_reference" as const,
        },
      },
    },
  ] as const;

  for (const scenario of scenarios) {
    const validated = validateAgentProviderAdapter(
      resourceCapabilities,
      adapter((input) => {
        const opened = session({
          generatedResources: {
            kind: "supported",
            getGeneratedResource: async () => scenario.inspection,
          },
        });
        input.onBindingCreated(opened.binding);
        return opened;
      }),
    );
    const opened = await validated.createSession({
      sessionId,
      workingDirectory: "/host/session",
      configuration,
      onBindingCreated: () => undefined,
    });
    assert.equal(opened.generatedResources.kind, "supported");
    if (opened.generatedResources.kind !== "supported") continue;
    const generatedResources = opened.generatedResources;
    await assert.rejects(
      async () => generatedResources.getGeneratedResource({
        resourceId: scenario.resourceId,
      }),
      (error: unknown) =>
        error instanceof AgentProviderContractError
        && error.code === "output_resource_mismatch",
      scenario.name,
    );
    await opened.close({ reason: "contract_rejected" });
  }
});

test("interaction observations enforce per-turn bounds and forward-only lifecycles", async () => {
  const occurredAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const operationCapabilities = parseAgentCapabilities({
    ...capabilities,
    operations: {
      kind: "supported",
      operationKinds: ["session_control"],
      fieldKinds: ["boolean"],
      executionModes: ["immediate"],
      maxOperations: 1,
      maxFieldsPerOperation: 1,
    },
  });
  const collaborationCapabilities = parseAgentCapabilities({
    ...capabilities,
    collaboration: {
      kind: "supported",
      roles: ["reviewer"],
      controlActions: ["spawn", "inspect"],
      maxDepth: 2,
      maxChildrenPerNode: 1,
      maxActiveNodes: 2,
    },
  });
  const resourceCapabilities = parseAgentCapabilities({
    ...capabilities,
    generatedResources: {
      kind: "supported",
      resourceKinds: ["image"],
      maxResourcesPerTurn: 1,
      maxBytesPerResource: 1_024,
    },
  });
  const completedOperation = {
    invocationId: "invocation:observed" as never,
    status: "completed" as const,
  };
  const completedCollaboration = {
    collaborationId: "collaboration:observed" as never,
    rootCollaborationId: "collaboration:observed" as never,
    role: "reviewer" as const,
    title: "Interaction lifecycle review",
    status: "completed" as const,
    objective: "Review the interaction lifecycle.",
    usage: { kind: "unavailable" as const },
    outcome: { kind: "completed" as const },
    createdAt: occurredAt,
    updatedAt: occurredAt,
    terminalAt: occurredAt,
  };
  const scenarios: readonly {
    readonly name: string;
    readonly capabilities: AgentCapabilities;
    readonly expectedCode:
      | "invalid_operation_result"
      | "invalid_collaboration_transition"
      | "output_capability_mismatch"
      | "output_collaboration_mismatch";
    readonly ports: Partial<AgentProviderSession>;
    readonly outputs: readonly AgentProviderOutput[];
  }[] = [
    {
      name: "terminal operation revival",
      capabilities: operationCapabilities,
      expectedCode: "invalid_operation_result",
      ports: {
        operations: {
          kind: "supported",
          listOperations: async () => ({ revision: 1, operations: [] }),
          invokeOperation: async ({ invocation }) => ({
            invocationId: invocation.invocationId,
            status: "completed",
          }),
        },
      },
      outputs: [
        createAgentEventOutput({
          ...eventBase(parseAgentTurnId("turn:operation-lifecycle"), occurredAt),
          type: "operation.updated",
          payload: { result: completedOperation },
        }),
        createAgentEventOutput({
          ...eventBase(parseAgentTurnId("turn:operation-lifecycle"), occurredAt),
          type: "operation.updated",
          payload: { result: { ...completedOperation, status: "accepted" } },
        }),
      ],
    },
    {
      name: "terminal collaboration revival",
      capabilities: collaborationCapabilities,
      expectedCode: "invalid_collaboration_transition",
      ports: {
        collaboration: {
          kind: "supported",
          spawnCollaboration: async ({ spawn }) => ({
            collaborationId: spawn.collaborationId,
            rootCollaborationId: spawn.collaborationId,
            role: spawn.role,
            title: spawn.title,
            status: "queued",
            objective: spawn.objective,
            usage: { kind: "unavailable" },
            createdAt: occurredAt,
            updatedAt: occurredAt,
          }),
          controlCollaboration: async () => completedCollaboration,
        },
      },
      outputs: [
        createAgentEventOutput({
          ...eventBase(parseAgentTurnId("turn:collaboration-lifecycle"), occurredAt),
          type: "collaboration.updated",
          payload: { node: completedCollaboration },
        }),
        createAgentEventOutput({
          ...eventBase(parseAgentTurnId("turn:collaboration-lifecycle"), occurredAt),
          type: "collaboration.updated",
          payload: {
            node: {
              collaborationId: completedCollaboration.collaborationId,
              rootCollaborationId: completedCollaboration.rootCollaborationId,
              role: completedCollaboration.role,
              title: completedCollaboration.title,
              status: "running",
              objective: completedCollaboration.objective,
              usage: completedCollaboration.usage,
              createdAt: completedCollaboration.createdAt,
              updatedAt: completedCollaboration.updatedAt,
            },
          },
        }),
      ],
    },
    {
      name: "terminal collaboration parent extension",
      capabilities: collaborationCapabilities,
      expectedCode: "output_collaboration_mismatch",
      ports: {
        collaboration: {
          kind: "supported",
          spawnCollaboration: async ({ spawn }) => ({
            collaborationId: spawn.collaborationId,
            rootCollaborationId: spawn.collaborationId,
            role: spawn.role,
            title: spawn.title,
            status: "queued",
            objective: spawn.objective,
            usage: { kind: "unavailable" },
            createdAt: occurredAt,
            updatedAt: occurredAt,
          }),
          controlCollaboration: async () => completedCollaboration,
        },
      },
      outputs: [
        createAgentEventOutput({
          ...eventBase(parseAgentTurnId("turn:collaboration-terminal-parent"), occurredAt),
          type: "collaboration.updated",
          payload: { node: completedCollaboration },
        }),
        createAgentEventOutput({
          ...eventBase(parseAgentTurnId("turn:collaboration-terminal-parent"), occurredAt),
          type: "collaboration.updated",
          payload: {
            node: {
              collaborationId: "collaboration:observed-child" as never,
              rootCollaborationId: completedCollaboration.collaborationId,
              parentCollaborationId: completedCollaboration.collaborationId,
              role: "reviewer",
              title: "Late child",
              status: "running",
              objective: "Attempt to extend a completed collaboration.",
              usage: { kind: "unavailable" },
              createdAt: occurredAt,
              updatedAt: occurredAt,
            },
          },
        }),
      ],
    },
    {
      name: "collaboration node count",
      capabilities: collaborationCapabilities,
      expectedCode: "output_capability_mismatch",
      ports: {
        collaboration: {
          kind: "supported",
          spawnCollaboration: async ({ spawn }) => ({
            collaborationId: spawn.collaborationId,
            rootCollaborationId: spawn.collaborationId,
            role: spawn.role,
            title: spawn.title,
            status: "queued",
            objective: spawn.objective,
            usage: { kind: "unavailable" },
            createdAt: occurredAt,
            updatedAt: occurredAt,
          }),
          controlCollaboration: async () => completedCollaboration,
        },
      },
      outputs: Array.from(
        { length: AGENT_COLLABORATION_GRAPH_LIMITS.maxNodes + 1 },
        (_, index) => {
          const collaborationId = `collaboration:observed:${index}` as never;
          return createAgentEventOutput({
            ...eventBase(parseAgentTurnId("turn:collaboration-node-limit"), occurredAt),
            type: "collaboration.updated",
            payload: {
              node: {
                ...completedCollaboration,
                collaborationId,
                rootCollaborationId: collaborationId,
                title: `Observed collaboration ${index}`,
              },
            },
          });
        },
      ),
    },
    {
      name: "same timestamp collaboration mutation",
      capabilities: collaborationCapabilities,
      expectedCode: "invalid_collaboration_transition",
      ports: {
        collaboration: {
          kind: "supported",
          spawnCollaboration: async ({ spawn }) => ({
            collaborationId: spawn.collaborationId,
            rootCollaborationId: spawn.collaborationId,
            role: spawn.role,
            title: spawn.title,
            status: "queued",
            objective: spawn.objective,
            usage: { kind: "unavailable" },
            createdAt: occurredAt,
            updatedAt: occurredAt,
          }),
          controlCollaboration: async () => completedCollaboration,
        },
      },
      outputs: [
        createAgentEventOutput({
          ...eventBase(parseAgentTurnId("turn:collaboration-same-time"), occurredAt),
          type: "collaboration.updated",
          payload: {
            node: {
              ...completedCollaboration,
              status: "running",
              outcome: undefined,
              terminalAt: undefined,
            },
          },
        }),
        createAgentEventOutput({
          ...eventBase(parseAgentTurnId("turn:collaboration-same-time"), occurredAt),
          type: "collaboration.updated",
          payload: {
            node: {
              ...completedCollaboration,
              status: "waiting",
              progress: "Waiting without advancing the observation clock.",
              outcome: undefined,
              terminalAt: undefined,
            },
          },
        }),
      ],
    },
    {
      name: "generated resource count",
      capabilities: resourceCapabilities,
      expectedCode: "output_capability_mismatch",
      ports: {
        generatedResources: {
          kind: "supported",
          getGeneratedResource: async ({ resourceId }) => ({
            descriptor: {
              resourceId,
              kind: "image",
              status: "pending",
              displayName: "Preview",
              producer: { kind: "session", sessionId },
              createdAt: occurredAt,
            },
          }),
        },
      },
      outputs: [
        createAgentEventOutput({
          ...eventBase(parseAgentTurnId("turn:resource-limit"), occurredAt),
          type: "resource.updated",
          payload: {
            resource: {
              resourceId: "resource:first" as never,
              kind: "image",
              status: "pending",
              displayName: "First preview",
              producer: { kind: "turn", turnId: parseAgentTurnId("turn:resource-limit") },
              createdAt: occurredAt,
            },
          },
        }),
        createAgentEventOutput({
          ...eventBase(parseAgentTurnId("turn:resource-limit"), occurredAt),
          type: "resource.updated",
          payload: {
            resource: {
              resourceId: "resource:second" as never,
              kind: "image",
              status: "pending",
              displayName: "Second preview",
              producer: { kind: "turn", turnId: parseAgentTurnId("turn:resource-limit") },
              createdAt: occurredAt,
            },
          },
        }),
      ],
    },
  ];

  for (const scenario of scenarios) {
    const turnId = scenario.outputs[0]!.kind === "event"
      ? scenario.outputs[0].event.turnId!
      : parseAgentTurnId(`turn:${scenario.name}`);
    const validated = validateAgentProviderAdapter(
      scenario.capabilities,
      adapter((input) => {
        const opened = session({
          ...scenario.ports,
          startTurn: fixtureTurn(async function* () {
            yield createAgentEventOutput({
              ...eventBase(turnId, occurredAt),
              type: "turn.started",
              payload: {},
            });
            yield* scenario.outputs;
          }),
        });
        input.onBindingCreated(opened.binding);
        return opened;
      }),
    );
    const opened = await validated.createSession({
      sessionId,
      workingDirectory: "/host/session",
      configuration,
      onBindingCreated: () => undefined,
    });
    await assert.rejects(
      async () => (collectOutputs(opened.startTurn({
        turnId,
        interactionMode: "default",
        parts: [{ type: "text", text: "Observe interactions." }],
      }).outputs)),
      (error: unknown) =>
        error instanceof AgentProviderContractError
        && error.code === scenario.expectedCode,
      scenario.name,
    );
    await opened.close({ reason: "contract_rejected" });
  }
});

test("only an open unknown item can acquire a different classification", async (t) => {
  const turnId = parseAgentTurnId("turn:item-classification");
  const itemId = parseAgentItemId("item:classification");
  const base = eventBase(turnId, parseAgentIsoDateTime("2026-08-04T00:00:00.000Z"));
  const start = (itemKind: "unknown" | "assistant_message") => createAgentEventOutput({
    ...base, type: "item.started", payload: { itemId, itemKind, status: "in_progress" },
  });
  const end = (itemKind: "unknown" | "assistant_message" | "reasoning") => createAgentEventOutput({
    ...base, type: "item.completed", payload: { itemId, itemKind, status: "completed" },
  });
  const scenarios = [
    { name: "open unknown becomes assistant", allowed: true, observations: [start("unknown"), end("assistant_message")] },
    { name: "known kind changes to another kind", observations: [start("assistant_message"), end("reasoning")] },
    { name: "known kind reverts to unknown", observations: [start("assistant_message"), end("unknown")] },
    { name: "terminal unknown cannot change", observations: [start("unknown"), end("unknown"), end("assistant_message")] },
    { name: "unknown cannot be started again", observations: [start("unknown"), start("assistant_message")] },
  ];
  for (const scenario of scenarios) await t.test(scenario.name, async () => {
    const validated = validateAgentProviderAdapter(capabilities, adapter((input) => {
      const opened = session({ startTurn: fixtureTurn(async function* () {
        yield createAgentEventOutput({ ...base, type: "turn.started", payload: {} });
        yield* scenario.observations;
        yield createAgentEventOutput({ ...base, type: "turn.completed",
          payload: { outcome: "completed", structuredOutput: { kind: "not_requested" } } });
      }) });
      input.onBindingCreated(opened.binding);
      return opened;
    }));
    const opened = await validated.createSession({ sessionId, workingDirectory: "/host/session", configuration,
      onBindingCreated: () => undefined });
    try {
      const output = collectOutputs(opened.startTurn({
        turnId, interactionMode: "default", parts: [{ type: "text", text: "Observe native item classification." }],
      }).outputs);
      if (scenario.allowed) assert.deepEqual((await output).slice(1, -1), scenario.observations);
      else await assert.rejects(output, (error: unknown) =>
        error instanceof AgentProviderContractError && error.code === "invalid_turn_sequence");
    } finally { await opened.close({ reason: "idle" }); }
  });
});

test("collaboration display fields can receive further masking with an advancing timestamp", async (t) => {
  const turnId = parseAgentTurnId("turn:collaboration-masking");
  const occurredAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const later = parseAgentIsoDateTime("2026-08-04T00:00:00.001Z");
  const id = parseAgentCollaborationId("collaboration:worker");
  const original: AgentCollaborationNode = {
    collaborationId: id, rootCollaborationId: id, role: "reviewer", status: "running",
    title: "Worker fixture-key", objective: "Review fixture-key and [REDACTED].",
    createdAt: occurredAt, updatedAt: occurredAt, usage: { kind: "unavailable" },
  };
  const mask = { title: "Worker [REDACTED]", objective: "Review [REDACTED] and [REDACTED]." };
  const configured = parseAgentCapabilities({
    ...capabilities,
    collaboration: { kind: "supported", roles: ["reviewer"], controlActions: ["inspect"],
      maxDepth: 2, maxChildrenPerNode: 1, maxActiveNodes: 2 },
  });
  const scenarios: readonly { name: string; changes: Partial<AgentCollaborationNode>; code?: string }[] = [
    { name: "further masking", changes: mask },
    { name: "changed ordinary title", changes: { ...mask, title: "Other [REDACTED]" }, code: "output_collaboration_mismatch" },
    { name: "unmasked existing placeholder", changes: { objective: "Review fixture-key and exposed." }, code: "output_collaboration_mismatch" },
    { name: "masking without advancing time", changes: { ...mask, updatedAt: occurredAt }, code: "invalid_collaboration_transition" },
    { name: "changed node creation time", changes: { ...mask, createdAt: later }, code: "output_collaboration_mismatch" },
  ];
  for (const scenario of scenarios) await t.test(scenario.name, async () => {
    const next = { ...original, updatedAt: later, ...scenario.changes };
    const base = eventBase(turnId, occurredAt);
    const validated = validateAgentProviderAdapter(configured, adapter((input) => {
      const opened = session({
        collaboration: { kind: "supported", spawnCollaboration: async () => original, controlCollaboration: async () => next },
        startTurn: fixtureTurn(async function* () {
          yield createAgentEventOutput({ ...base, type: "turn.started", payload: {} });
          yield createAgentEventOutput({ ...base, type: "collaboration.updated", payload: { node: original } });
          yield createAgentEventOutput({ ...base, occurredAt: later, type: "collaboration.updated", payload: { node: next } });
          yield createAgentEventOutput({ ...base, occurredAt: later, type: "turn.completed",
            payload: { outcome: "completed", structuredOutput: { kind: "not_requested" } } });
        }),
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }));
    const opened = await validated.createSession({ sessionId, workingDirectory: "/host/session", configuration,
      onBindingCreated: () => undefined });
    try {
      const output = collectOutputs(opened.startTurn({
        turnId, interactionMode: "default", parts: [{ type: "text", text: "Observe collaboration labels." }],
      }).outputs);
      if (!scenario.code) assert.deepEqual((await output).flatMap((entry) =>
        entry.kind === "event" && entry.event.type === "collaboration.updated" ? [entry.event.payload.node] : []),
      [original, next]);
      else await assert.rejects(output, (error: unknown) =>
        error instanceof AgentProviderContractError && error.code === scenario.code);
    } finally { await opened.close({ reason: "idle" }); }
  });
});

test("collaboration controls preserve unread stream updates and still validate identity", async (t) => {
  const turnId = parseAgentTurnId("turn:collaboration-unread");
  const at = (index: number) => parseAgentIsoDateTime(`2026-08-04T00:00:00.00${index}Z`);
  const id = parseAgentCollaborationId("collaboration:unread-worker");
  const initial: AgentCollaborationNode = {
    collaborationId: id, rootCollaborationId: id, role: "reviewer", status: "running",
    title: "Worker", objective: "Review the fixture", usage: { kind: "unavailable" },
    createdAt: at(0), updatedAt: at(0),
  };
  const intermediate = [1, 2].map((index) => ({
    ...initial, progress: `Update ${index}`, updatedAt: at(index),
  }));
  const scenarios = ["inspect", "stop", "invalid inspect", "regressing stream", "spawn", "invalid first spawn update"] as const;
  for (const scenario of scenarios) await t.test(scenario, async () => {
    const spawning = scenario === "spawn" || scenario === "invalid first spawn update";
    const final: AgentCollaborationNode = {
      ...initial, status: scenario === "stop" ? "canceled" : "completed",
      updatedAt: at(4), terminalAt: at(4),
      outcome: scenario === "stop" ? { kind: "canceled", reason: "user_requested" } : { kind: "completed" },
    };
    const snapshot: AgentCollaborationNode = scenario === "stop"
      ? final : { ...initial, progress: "Current update", updatedAt: at(3) };
    const nodeOutput = (node: AgentCollaborationNode) => createAgentEventOutput({
      ...eventBase(turnId, node.updatedAt), type: "collaboration.updated", payload: { node },
    });
    const prepared = [nodeOutput(scenario === "invalid first spawn update" ? { ...initial, title: "Different worker" } : initial), ...intermediate.map(nodeOutput),
      ...(scenario === "regressing stream" ? [nodeOutput({ ...initial, progress: "Regressed", updatedAt: at(1) })] : []),
      nodeOutput(final)];
    const configured = parseAgentCapabilities({
      ...capabilities,
      collaboration: { kind: "supported", roles: ["reviewer"], controlActions: ["spawn", "stop", "inspect"],
        maxDepth: 2, maxChildrenPerNode: 1, maxActiveNodes: 2 },
    });
    const validated = validateAgentProviderAdapter(configured, adapter((input) => {
      const opened = session({
        collaboration: { kind: "supported", async spawnCollaboration({ onProviderExecutionStarted }) {
          onProviderExecutionStarted?.();
          return snapshot;
        },
          async controlCollaboration({ onProviderExecutionStarted }) {
            onProviderExecutionStarted?.();
            return scenario === "invalid inspect" ? { ...snapshot, title: "Different worker" } : snapshot;
          } },
        startTurn: fixtureTurn(async function* () {
          yield createAgentEventOutput({ ...eventBase(turnId, at(0)), type: "turn.started", payload: {} });
          yield* prepared;
          yield createAgentEventOutput({ ...eventBase(turnId, at(5)), type: "turn.completed",
            payload: { outcome: "completed", structuredOutput: { kind: "not_requested" } } });
        }),
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }));
    const opened = await validated.createSession({ sessionId, workingDirectory: "/host/session", configuration,
      onBindingCreated() {} });
    try {
      const reader = opened.startTurn({
        turnId, interactionMode: "default", parts: [{ type: "text", text: "Review the fixture." }],
      }).outputs[Symbol.asyncIterator]();
      assert.equal((await reader.next()).value?.event?.type, "turn.started");
      assert.equal(opened.collaboration.kind, "supported");
      if (spawning) {
        assert.deepEqual(await opened.collaboration.spawnCollaboration({ spawn: {
          collaborationId: id, role: initial.role, title: initial.title,
          objective: initial.objective, createdAt: initial.createdAt,
        } }), snapshot);
        if (scenario === "invalid first spawn update") {
          await assert.rejects(reader.next(), /immutable collaboration identity/);
          return;
        }
      }
      assert.deepEqual((await reader.next()).value, prepared[0]);
      const control = async () => opened.collaboration.kind === "supported"
        ? opened.collaboration.controlCollaboration({ control: scenario === "stop"
          ? { action: "stop", collaborationId: id, reason: "user_requested" }
          : { action: "inspect", collaborationId: id } })
        : assert.fail("Expected collaboration controls");
      if (scenario === "invalid inspect") {
        await assert.rejects(control, (error: unknown) => error instanceof AgentProviderDelegatedOperationError
          && error.cause instanceof AgentProviderContractError && error.cause.code === "output_collaboration_mismatch");
        return;
      }
      if (!spawning) assert.deepEqual(await control(), snapshot);
      for (const update of prepared.slice(1, 3)) assert.deepEqual((await reader.next()).value, update);
      if (scenario === "regressing stream") {
        await assert.rejects(reader.next(), /immutable collaboration identity/);
      } else {
        assert.deepEqual((await reader.next()).value, nodeOutput(final));
        assert.equal((await reader.next()).value?.event?.type, "turn.completed");
        assert.equal((await reader.next()).done, true);
      }
    } finally { await opened.close({ reason: "idle" }); }
  });
});

test("collaboration capacity follows native order across queued updates and control results", async (t) => {
  const turnId = parseAgentTurnId("turn:collaboration-capacity");
  const at = (index: number) => parseAgentIsoDateTime(`2026-08-04T00:00:00.00${index}Z`);
  const running = (name: string, index: number): AgentCollaborationNode => {
    const id = parseAgentCollaborationId(`collaboration:${name}`);
    return { collaborationId: id, rootCollaborationId: id, role: "reviewer", title: name,
      objective: "Review the fixture.", status: "running", createdAt: at(index),
      updatedAt: at(index), usage: { kind: "unavailable" } };
  };
  const completed = (node: AgentCollaborationNode, index: number): AgentCollaborationNode => ({
    ...node, status: "completed", updatedAt: at(index), terminalAt: at(index), outcome: { kind: "completed" },
  });
  const update = (node: AgentCollaborationNode) => createAgentEventOutput({
    ...eventBase(turnId, node.updatedAt), type: "collaboration.updated", payload: { node },
  });
  const scenarios = ["stop", "queued", "overlap", "completed spawn overlap", "future stop",
    "same-time overlap", "same-time ordered end"] as const;
  for (const maxActiveNodes of [1, 2, 4]) for (const scenario of scenarios) {
    await t.test(`${scenario} at capacity ${maxActiveNodes}`, async () => {
      const stopping = scenario === "stop" || scenario === "future stop";
      const overlap = scenario === "overlap" || scenario === "completed spawn overlap";
      const sameTime = scenario === "same-time overlap" || scenario === "same-time ordered end";
      const a = running("a", 1), b = running("b", 3), startedC = running("c", overlap ? 2 : 5);
      const c = scenario === "completed spawn overlap" ? completed(startedC, 5) : startedC;
      const endedA: AgentCollaborationNode = stopping
        ? { ...completed(a, scenario === "future stop" ? 5 : 2), status: "canceled", outcome: { kind: "canceled", reason: "user_requested" } }
        : completed(a, sameTime ? 3 : 2);
      const entered = Array.from({ length: maxActiveNodes - 1 }, (_, index) => update(running(`filler-${index}`, 0)));
      entered.push(update(a));
      const queued = scenario === "same-time overlap"
        ? [update(b), update(endedA), update(completed(b, 4))]
        : [...(stopping ? [] : [update(endedA)]), update(b), update(completed(b, 4))];
      if (scenario === "queued") queued.push(update(c), update(completed(c, 6)));
      const terminal = createAgentEventOutput({ ...eventBase(turnId, at(7)), type: "turn.completed",
        payload: { outcome: "completed", structuredOutput: { kind: "not_requested" } } });
      const configured = parseAgentCapabilities({ ...capabilities, collaboration: {
        kind: "supported", roles: ["reviewer"], controlActions: ["spawn", "stop", "inspect"],
        maxDepth: 2, maxChildrenPerNode: 1, maxActiveNodes,
      } });
      const validated = validateAgentProviderAdapter(configured, adapter((input) => {
        const opened = session({
          collaboration: { kind: "supported",
            async spawnCollaboration({ onProviderExecutionStarted }) { onProviderExecutionStarted?.(); return c; },
            async controlCollaboration({ onProviderExecutionStarted }) { onProviderExecutionStarted?.(); return endedA; },
          },
          startTurn: fixtureTurn(async function* () {
            yield createAgentEventOutput({ ...eventBase(turnId, at(0)), type: "turn.started", payload: {} });
            yield* entered;
            yield* queued;
            yield terminal;
          }),
        });
        input.onBindingCreated(opened.binding);
        return opened;
      }));
      const opened = await validated.createSession({ sessionId, workingDirectory: "/host/session", configuration, onBindingCreated() {} });
      try {
        const reader = opened.startTurn({ turnId, interactionMode: "default", parts: [{ type: "text", text: "Review the fixture." }] })
          .outputs[Symbol.asyncIterator]();
        assert.equal((await reader.next()).value?.event?.type, "turn.started");
        for (const event of entered) assert.deepEqual((await reader.next()).value, event);
        const collaboration = opened.collaboration;
        assert(collaboration.kind === "supported");
        const control = stopping
          ? { action: "stop", collaborationId: a.collaborationId, reason: "user_requested" } as const
          : { action: "inspect", collaborationId: a.collaborationId } as const;
        assert.deepEqual(await collaboration.controlCollaboration({ control }), endedA);
        if (!stopping && !sameTime) {
          assert.deepEqual(await collaboration.spawnCollaboration({ spawn: { collaborationId: c.collaborationId, role: c.role,
            title: c.title, objective: c.objective, createdAt: c.createdAt } }), c);
        }
        if (overlap || scenario === "future stop" || scenario === "same-time overlap") {
          if (overlap) assert.deepEqual((await reader.next()).value, queued[0]);
          await assert.rejects(reader.next(), (error: unknown) =>
            error instanceof AgentProviderContractError && error.code === "output_capability_mismatch");
          return;
        }
        for (const event of queued) assert.deepEqual((await reader.next()).value, event);
        assert.deepEqual((await reader.next()).value, terminal);
        assert.equal((await reader.next()).done, true);
      } finally { await opened.close({ reason: "idle" }); }
    });
  }
});

test("session operation observations preserve backpressure and reject turn lifecycle output", async (context) => {
  for (const turnCompletionFromOperation of [false, true]) {
    await context.test(turnCompletionFromOperation ? "turn completion rejected" : "compaction accepted", async () => {
      const operationId = parseAgentOperationId("compact-context");
      const invocationId = parseAgentOperationInvocationId(
        "invocation:compact-context",
      );
      const observationTurnId = parseAgentTurnId(
        "operation-observation:compact-context",
      );
      const operationCapabilities = parseAgentCapabilities({
        ...capabilities,
        context: {
          usage: { kind: "unsupported" },
          compaction: {
            kind: "supported",
            triggers: ["manual"],
            sameSessionContinuation: true,
          },
        },
        operations: {
          kind: "supported",
          operationKinds: ["session_control"],
          fieldKinds: ["text"],
          executionModes: ["immediate"],
          maxOperations: 1,
          maxFieldsPerOperation: 1,
        },
      });
      const outputEntered = Promise.withResolvers<void>();
      const releaseOutput = Promise.withResolvers<void>();
      let deliveredOutputs = 0;
      const validated = validateAgentProviderAdapter(
        operationCapabilities,
        adapter((input) => {
          const opened = session({
            operations: {
              kind: "supported",
              listOperations: async () => ({
                revision: 1,
                operations: [{
                  operationId,
                  revision: 1,
                  kind: "session_control",
                  title: "Compact context",
                  context: "session",
                  timing: "idle_session",
                  executionMode: "immediate",
                  fields: [],
                  confirmation: "required",
                  idempotency: "required",
                  resultKind: "none",
                }],
              }),
              invokeOperation: async (operationInput) => {
                operationInput.onProviderExecutionStarted?.();
                await operationInput.onOutput?.(createAgentEventOutput({
                  protocolVersion: 14,
                  type: "item.completed",
                  sessionId,
                  turnId: operationInput.observationTurnId,
                  occurredAt: "2026-08-04T00:00:00.000Z",
                  payload: {
                    itemId: parseAgentItemId("operation-compaction:item"),
                    itemKind: "context_compaction",
                    status: "completed",
                    details: { trigger: "manual" },
                  },
                }));
                if (turnCompletionFromOperation) {
                  await operationInput.onOutput?.(createAgentEventOutput({
                    protocolVersion: 14, type: "turn.completed", sessionId,
                    turnId: operationInput.observationTurnId, occurredAt: "2026-10-11T00:00:00.000Z",
                    payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
                  }));
                }
                return {
                  invocationId: operationInput.invocation.invocationId,
                  status: "completed",
                };
              },
            },
          });
          input.onBindingCreated(opened.binding);
          return opened;
        }),
      );
      const opened = await validated.createSession({
        sessionId,
        workingDirectory: "/host/session",
        configuration,
        onBindingCreated: () => undefined,
      });
      assert.equal(opened.operations.kind, "supported");
      if (opened.operations.kind !== "supported") return;

      const operation = Promise.resolve(opened.operations.invokeOperation({
        invocation: {
          invocationId,
          operationId,
          expectedRevision: 1,
          values: [],
        },
        observationTurnId,
        onOutput: async (output) => {
          deliveredOutputs += 1;
          assert.equal(output.kind, "event");
          if (output.kind === "event") {
            assert.equal(output.event.turnId, observationTurnId);
            assert.equal(output.event.type, "item.completed");
          }
          outputEntered.resolve();
          await releaseOutput.promise;
        },
      }));
      await outputEntered.promise;
      assert.equal(
        await Promise.race([
          operation.then(() => "settled"),
          new Promise<"backpressured">((resolve) =>
            setImmediate(() => resolve("backpressured"))
          ),
        ]),
        "backpressured",
      );
      releaseOutput.resolve();
      if (turnCompletionFromOperation) {
        await assert.rejects(operation, (error: unknown) =>
          error instanceof AgentProviderDelegatedOperationError
          && error.operation === "invoke_operation"
          && error.providerExecution === "started"
          && error.cause instanceof AgentProviderContractError
          && error.cause.code === "invalid_turn_sequence"
          && error.cause.message === "Provider emitted turn-owned output from a session operation.");
      } else {
        assert.deepEqual(await operation, {
          invocationId,
          status: "completed",
        });
      }
      assert.equal(deliveredOutputs, 1);
      await opened.close({ reason: "idle" });
    });
  }
});

test("collaboration spawn validates every immutable identity field after delegation", async () => {
  const collaborationCapabilities = parseAgentCapabilities({
    ...capabilities,
    collaboration: {
      kind: "supported",
      roles: ["reviewer"],
      controlActions: ["spawn", "inspect"],
      maxDepth: 2,
      maxChildrenPerNode: 1,
      maxActiveNodes: 2,
    },
  });
  const createdAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");

  for (const mismatch of ["title", "createdAt"] as const) {
    const validated = validateAgentProviderAdapter(
      collaborationCapabilities,
      adapter((input) => {
        const opened = session({
          collaboration: {
            kind: "supported",
            spawnCollaboration: async ({ spawn, onProviderExecutionStarted }) => {
              onProviderExecutionStarted?.();
              const nodeCreatedAt = mismatch === "createdAt"
                ? parseAgentIsoDateTime("2026-08-04T00:00:01.000Z")
                : spawn.createdAt;
              return {
                collaborationId: spawn.collaborationId,
                rootCollaborationId: spawn.collaborationId,
                role: spawn.role,
                title: mismatch === "title" ? "Provider-rewritten title" : spawn.title,
                status: "queued",
                objective: spawn.objective,
                usage: { kind: "unavailable" },
                createdAt: nodeCreatedAt,
                updatedAt: nodeCreatedAt,
              };
            },
            controlCollaboration: async () => {
              throw new Error("control must not run");
            },
          },
        });
        input.onBindingCreated(opened.binding);
        return opened;
      }),
    );
    const opened = await validated.createSession({
      sessionId,
      workingDirectory: "/host/session",
      configuration,
      onBindingCreated: () => undefined,
    });
    const collaboration = opened.collaboration;
    assert.equal(collaboration.kind, "supported");
    if (collaboration.kind !== "supported") continue;

    await assert.rejects(
      async () => collaboration.spawnCollaboration({
        spawn: {
          collaborationId: `collaboration:${mismatch}` as never,
          role: "reviewer",
          title: "Review the implementation",
          objective: "Find correctness defects.",
          createdAt,
        },
      }),
      (error: unknown) =>
        error instanceof AgentProviderDelegatedOperationError
        && error.operation === "spawn_collaboration"
        && error.providerExecution === "started"
        && error.cause instanceof AgentProviderContractError
        && error.cause.code === "output_collaboration_mismatch",
      mismatch,
    );
    await opened.close({ reason: "contract_rejected" });
  }
});

test("collaboration spawn reserves active capacity before provider delegation", async () => {
  const collaborationCapabilities = parseAgentCapabilities({
    ...capabilities,
    collaboration: {
      kind: "supported",
      roles: ["reviewer"],
      controlActions: ["spawn", "inspect"],
      maxDepth: 2,
      maxChildrenPerNode: 1,
      maxActiveNodes: 1,
    },
  });
  const createdAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  let providerInvocations = 0;
  let releaseProvider!: () => void;
  const providerGate = new Promise<void>((resolve) => {
    releaseProvider = resolve;
  });
  const validated = validateAgentProviderAdapter(
    collaborationCapabilities,
    adapter((input) => {
      const opened = session({
        collaboration: {
          kind: "supported",
          spawnCollaboration: async ({ spawn, onProviderExecutionStarted }) => {
            providerInvocations += 1;
            onProviderExecutionStarted?.();
            await providerGate;
            return {
              collaborationId: spawn.collaborationId,
              rootCollaborationId: spawn.collaborationId,
              role: spawn.role,
              title: spawn.title,
              status: "running",
              objective: spawn.objective,
              usage: { kind: "unavailable" },
              createdAt: spawn.createdAt,
              updatedAt: spawn.createdAt,
            };
          },
          controlCollaboration: async () => {
            throw new Error("control must not run");
          },
        },
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const collaboration = opened.collaboration;
  assert.equal(collaboration.kind, "supported");
  if (collaboration.kind !== "supported") return;

  const firstSpawn = collaboration.spawnCollaboration({
    spawn: {
      collaborationId: "collaboration:reserved" as never,
      role: "reviewer",
      title: "Reserved review",
      objective: "Hold the only active collaboration slot.",
      createdAt,
    },
  });
  assert.equal(providerInvocations, 1);
  await assert.rejects(
    async () => collaboration.spawnCollaboration({
      spawn: {
        collaborationId: "collaboration:over-capacity" as never,
        role: "reviewer",
        title: "Concurrent review",
        objective: "Attempt to exceed the active collaboration limit.",
        createdAt,
      },
    }),
    (error: unknown) =>
      error instanceof AgentProviderContractError
      && error.code === "input_capability_mismatch",
  );
  assert.equal(providerInvocations, 1);

  releaseProvider();
  assert.equal((await firstSpawn).collaborationId, "collaboration:reserved");
  await opened.close({ reason: "idle" });
});

test("collaboration spawn rejects terminal parents and exhausted node capacity before delegation", async () => {
  const collaborationCapabilities = parseAgentCapabilities({
    ...capabilities,
    collaboration: {
      kind: "supported",
      roles: ["reviewer"],
      controlActions: ["spawn", "inspect"],
      maxDepth: AGENT_COLLABORATION_GRAPH_LIMITS.maxDepth,
      maxChildrenPerNode:
        AGENT_COLLABORATION_GRAPH_LIMITS.maxChildrenPerNode,
      maxActiveNodes: AGENT_COLLABORATION_GRAPH_LIMITS.maxActiveNodes,
    },
  });
  const createdAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  let providerInvocations = 0;
  const validated = validateAgentProviderAdapter(
    collaborationCapabilities,
    adapter((input) => {
      const opened = session({
        collaboration: {
          kind: "supported",
          spawnCollaboration: async ({ spawn, onProviderExecutionStarted }) => {
            providerInvocations += 1;
            onProviderExecutionStarted?.();
            return {
              collaborationId: spawn.collaborationId,
              rootCollaborationId: spawn.collaborationId,
              role: spawn.role,
              title: spawn.title,
              status: "completed",
              objective: spawn.objective,
              usage: { kind: "unavailable" },
              outcome: { kind: "completed" },
              createdAt: spawn.createdAt,
              updatedAt: spawn.createdAt,
              terminalAt: spawn.createdAt,
            };
          },
          controlCollaboration: async () => {
            throw new Error("control must not run");
          },
        },
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const collaboration = opened.collaboration;
  assert.equal(collaboration.kind, "supported");
  if (collaboration.kind !== "supported") return;

  const rootId = "collaboration:terminal-parent" as never;
  await collaboration.spawnCollaboration({
    spawn: {
      collaborationId: rootId,
      role: "reviewer",
      title: "Completed root",
      objective: "Provide a terminal parent fixture.",
      createdAt,
    },
  });
  await assert.rejects(
    async () => collaboration.spawnCollaboration({
      spawn: {
        collaborationId: "collaboration:late-child" as never,
        parentCollaborationId: rootId,
        role: "reviewer",
        title: "Late child",
        objective: "Attempt to extend a completed collaboration.",
        createdAt,
      },
    }),
    (error: unknown) =>
      error instanceof AgentProviderContractError
      && error.code === "input_operation_mismatch",
  );
  assert.equal(providerInvocations, 1);

  for (
    let index = 1;
    index < AGENT_COLLABORATION_GRAPH_LIMITS.maxNodes;
    index += 1
  ) {
    await collaboration.spawnCollaboration({
      spawn: {
        collaborationId: `collaboration:terminal:${index}` as never,
        role: "reviewer",
        title: `Completed collaboration ${index}`,
        objective: "Fill the bounded collaboration graph.",
        createdAt,
      },
    });
  }
  assert.equal(
    providerInvocations,
    AGENT_COLLABORATION_GRAPH_LIMITS.maxNodes,
  );
  await assert.rejects(
    async () => collaboration.spawnCollaboration({
      spawn: {
        collaborationId: "collaboration:over-node-limit" as never,
        role: "reviewer",
        title: "Excess collaboration",
        objective: "Attempt to exceed the session graph node limit.",
        createdAt,
      },
    }),
    (error: unknown) =>
      error instanceof AgentProviderContractError
      && error.code === "input_capability_mismatch",
  );
  assert.equal(
    providerInvocations,
    AGENT_COLLABORATION_GRAPH_LIMITS.maxNodes,
  );

  await opened.close({ reason: "idle" });
});

test("final_diff permits late canonical retirement after an unavailable response receipt", async (t) => {
  const occurredAt = parseAgentIsoDateTime("2026-10-16T00:00:00.000Z");
  const turnId = parseAgentTurnId("final-diff-late-retirement");
  const itemId = parseAgentItemId("final-diff-retired-item");
  const request = approvalRequest({ requestId: parseAgentRequestId("final-diff-retired-request"), itemId });
  const receipt = { status: "rejected", requestState: "unavailable", error: {
    category: "permission", code: "native_unavailable", message: "The native callback is unavailable.",
    recovery: { kind: "none" },
  } } as const;
  let answerEntries = 0;
  const validated = validateAgentProviderAdapter(parseAgentCapabilities({
    ...requestCapabilities, output: { ...requestCapabilities.output, fileChanges: "final_diff" },
  }), adapter((input) => {
    const opened = session({ startTurn: () => ({
      turnId,
      outputs: (async function* () {
        const base = eventBase(turnId, occurredAt);
        yield createAgentEventOutput({ ...base, type: "turn.started", payload: {} });
        yield* waitingForRequestOutputs({ turnId, request, occurredAt });
        yield createAgentEventOutput({ ...base, type: "item.completed",
          payload: { itemId, itemKind: "unknown", status: "completed" } });
        yield createAgentEventOutput({ ...base, type: "turn.diff.updated",
          payload: { summary: "One file changed.", fileCount: 1, byteSize: 32 } });
        yield createAgentEventOutput({ ...base, type: "request.unavailable",
          payload: { requestId: request.requestId, reason: "withdrawn" } });
        yield createAgentEventOutput({ ...base, type: "turn.completed", payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" } });
      })(),
      async resolveRequest() { answerEntries += 1; return receipt; },
    }) });
    input.onBindingCreated(opened.binding);
    return opened;
  }));
  const opened = await validated.createSession({ sessionId, workingDirectory: "/host/session", configuration,
    onBindingCreated() {} });
  t.after(() => opened.close({ reason: "idle" }));
  const execution = opened.startTurn({ turnId, interactionMode: "default", parts: [{ type: "text", text: "Observe final output." }] });
  const iterator = execution.outputs[Symbol.asyncIterator]();
  const events: string[] = [];
  for (;;) {
    const result = await iterator.next();
    assert.equal(result.done, false);
    if (result.done || result.value.kind !== "event") throw new Error("Expected canonical output.");
    events.push(result.value.event.type);
    if (result.value.event.type === "turn.state_changed" && result.value.event.payload.state === "waiting_for_request") {
      assert.deepEqual(await execution.resolveRequest({ resolution: allowOnceResolution(request.requestId) }), receipt);
    }
    if (result.value.event.type === "turn.completed") break;
  }
  assert.deepEqual(events.slice(-3), ["turn.diff.updated", "request.unavailable", "turn.completed"]);
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });
  assert.equal(answerEntries, 1);
});

test("final_diff enforces one terminal materialization while structured diffs remain incremental", async (context) => {
  const occurredAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const finalDiffCapabilities = parseAgentCapabilities({
    ...capabilities,
    output: {
      ...capabilities.output,
      fileChanges: "final_diff",
      artifactKinds: ["diff"],
    },
  });
  const structuredDiffCapabilities = parseAgentCapabilities({
    ...capabilities,
    output: { ...capabilities.output, fileChanges: "structured" },
  });
  const finalDiffRequestCapabilities = parseAgentCapabilities({
    ...requestCapabilities,
    output: {
      ...requestCapabilities.output,
      fileChanges: "final_diff",
      artifactKinds: ["diff"],
    },
  });
  const structuredDiffRequestCapabilities = parseAgentCapabilities({
    ...requestCapabilities,
    output: {
      ...requestCapabilities.output,
      fileChanges: "structured",
    },
  });
  const finalDiffApprovalRequest = approvalRequest({
    requestId: parseAgentRequestId("request:final-diff-boundary"),
    title: "Pending operation",
  });
  const diffOutput = (turnId: AgentTurnId) =>
    createAgentEventOutput({
      ...eventBase(turnId, occurredAt),
      type: "turn.diff.updated",
      payload: { summary: "One file changed.", fileCount: 1, byteSize: 32 },
    });
  const contentOutput = (turnId: AgentTurnId) =>
    createAgentEventOutput({
      ...eventBase(turnId, occurredAt),
      type: "content.delta",
      payload: {
        itemId: parseAgentItemId("contract-final-diff-item"),
        streamKind: "assistant_text",
        delta: "Later turn content.",
      },
    });
  const completedOutput = (turnId: AgentTurnId) =>
    createAgentEventOutput({
      ...eventBase(turnId, occurredAt),
      type: "turn.completed",
      payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
    });
  const scenarios: readonly Readonly<{
    name: string;
    capabilities: AgentCapabilities;
    accepted: boolean;
    outputs: (turnId: AgentTurnId) => readonly AgentProviderOutput[];
  }>[] = [
    {
      name: "single terminal diff",
      capabilities: finalDiffCapabilities,
      accepted: true,
      outputs: (turnId) => [
        contentOutput(turnId),
        diffOutput(turnId),
        createAgentEventOutput({
          ...eventBase(turnId, occurredAt),
          type: "runtime.warning",
          payload: {
            code: "artifact_materialized",
            message: "The terminal diff was materialized with a warning.",
          },
        }),
        createAgentArtifactOutput({
          descriptor: {
            artifactId: parseAgentArtifactId("contract-final-diff"),
            kind: "diff",
            displayName: "working-tree.diff",
          },
          source: { kind: "bytes", bytes: new Uint8Array([1]) },
          delivery: "best_effort",
        }),
        completedOutput(turnId),
      ],
    },
    {
      name: "provider retry before final diff",
      capabilities: finalDiffCapabilities,
      accepted: true,
      outputs: (turnId) => [
        retryingOutput(turnId, occurredAt),
        contentOutput(turnId),
        diffOutput(turnId),
        completedOutput(turnId),
      ],
    },
    {
      name: "provider retry after final diff",
      capabilities: finalDiffCapabilities,
      accepted: false,
      outputs: (turnId) => [
        diffOutput(turnId),
        retryingOutput(turnId, occurredAt),
        completedOutput(turnId),
      ],
    },
    {
      name: "repeated final diff",
      capabilities: finalDiffCapabilities,
      accepted: false,
      outputs: (turnId) => [
        diffOutput(turnId),
        diffOutput(turnId),
        completedOutput(turnId),
      ],
    },
    {
      name: "content after final diff",
      capabilities: finalDiffCapabilities,
      accepted: false,
      outputs: (turnId) => [
        diffOutput(turnId),
        contentOutput(turnId),
        completedOutput(turnId),
      ],
    },
    {
      name: "final diff at request-waiting boundary",
      capabilities: finalDiffRequestCapabilities,
      accepted: false,
      outputs: (turnId) => [
        ...waitingForRequestOutputs({
          turnId,
          request: finalDiffApprovalRequest,
          occurredAt,
        }),
        diffOutput(turnId),
      ],
    },
    {
      name: "structured diff at request-waiting boundary",
      capabilities: structuredDiffRequestCapabilities,
      accepted: true,
      outputs: (turnId) => [
        ...waitingForRequestOutputs({
          turnId,
          request: finalDiffApprovalRequest,
          occurredAt,
        }),
        diffOutput(turnId),
      ],
    },
    {
      name: "structured incremental diffs",
      capabilities: structuredDiffCapabilities,
      accepted: true,
      outputs: (turnId) => [
        diffOutput(turnId),
        contentOutput(turnId),
        diffOutput(turnId),
        completedOutput(turnId),
      ],
    },
  ];

  for (const [index, scenario] of scenarios.entries()) {
    await context.test(scenario.name, async () => {
      const turnId = parseAgentTurnId(`contract-final-diff-${index}`);
      const validated = validateAgentProviderAdapter(
        scenario.capabilities,
        adapter((input) => {
          const opened = session({
            startTurn: fixtureTurn(async function* () {
              yield createAgentEventOutput({
                ...eventBase(turnId, occurredAt),
                type: "turn.started",
                payload: {},
              });
              yield* scenario.outputs(turnId);
              if (scenario.name === "structured diff at request-waiting boundary") {
                yield createAgentEventOutput({ ...eventBase(turnId, occurredAt), type: "turn.completed", payload: { structuredOutput: { kind: "not_requested" }, outcome: "canceled" } });
              }
            }),
          });
          input.onBindingCreated(opened.binding);
          return opened;
        }),
      );
      const opened = await validated.createSession({
        sessionId,
        workingDirectory: "/host/session",
        configuration,
        onBindingCreated: () => undefined,
      });
      const operation = collectOutputs(
        opened.startTurn({
          turnId,
          interactionMode: "default",
          parts: [{ type: "text", text: "Exercise diff sequencing." }],
        }).outputs,
      );
      if (scenario.accepted) {
        await operation;
      } else {
        await assert.rejects(
          operation,
          (error: unknown) =>
            error instanceof AgentProviderContractError &&
            error.code === "invalid_turn_sequence",
        );
      }
      await opened.close({ reason: "idle" });
    });
  }
});

test("elicitation capability admits only declared bounded field kinds", async () => {
  const occurredAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const textCapabilities = parseAgentCapabilities({
    ...capabilities,
    requests: {
      approval: { kind: "unsupported" },
      elicitation: {
        kind: "supported",
        fieldKinds: ["text"],
        maxFields: 1,
        sensitiveFields: false,
      },
    },
  });
  const structuredCapabilities = parseAgentCapabilities({
    ...capabilities,
    requests: {
      approval: { kind: "unsupported" },
      elicitation: {
        kind: "supported",
        fieldKinds: [
          "text",
          "single_select",
          "multi_select",
          "boolean",
          "confirmation",
        ],
        maxFields: 16,
        sensitiveFields: true,
      },
    },
  });
  const textRequest: AgentRequest = {
    requestKind: "elicitation",
    requestId: parseAgentRequestId("contract-text-elicitation"),
    prompt: "Provide a value.",
    fields: [
      {
        fieldId: parseAgentRequestFieldId("contract-text-field"),
        kind: "text",
        label: "Value",
        required: true,
        sensitivity: "ordinary",
        multiline: false,
        maxLength: 100,
      },
    ],
  };
  const structuredRequest: AgentRequest = {
    requestKind: "elicitation",
    requestId: parseAgentRequestId("contract-structured-elicitation"),
    prompt: "Choose a value.",
    fields: [
      {
        fieldId: parseAgentRequestFieldId("contract-choice-field"),
        kind: "single_select",
        label: "Choice",
        required: true,
        sensitivity: "ordinary",
        options: [{ value: "one", label: "One" }],
        allowOther: false,
      },
    ],
  };
  const openElicitationSession = async (
    declaredCapabilities: AgentCapabilities,
    request: AgentRequest,
  ) => {
    const validated = validateAgentProviderAdapter(
      declaredCapabilities,
      adapter((input) => {
        const opened = session({
          startTurn: fixtureTurn(async function* (turnInput) {
            yield createAgentEventOutput({
              ...eventBase(turnInput.turnId, occurredAt),
              type: "turn.started",
              payload: {},
            });
            for (const output of waitingForRequestOutputs({
              turnId: turnInput.turnId,
              request,
              occurredAt,
            })) {
              yield output;
            }
            yield createAgentEventOutput({ ...eventBase(turnInput.turnId, occurredAt), type: "turn.completed", payload: { structuredOutput: { kind: "not_requested" }, outcome: "canceled" } });
          }),
        });
        input.onBindingCreated(opened.binding);
        return opened;
      }),
    );
    return validated.createSession({
      sessionId,
      workingDirectory: "/host/session",
      configuration,
      onBindingCreated: () => undefined,
    });
  };

  for (const [declaredCapabilities, request, turnName] of [
    [textCapabilities, textRequest, "text-accepted"],
    [structuredCapabilities, structuredRequest, "structured-accepted"],
  ] as const) {
    const opened = await openElicitationSession(declaredCapabilities, request);
    const outputs = await collectOutputs(
      opened.startTurn({
        turnId: parseAgentTurnId(`contract-${turnName}`),
        interactionMode: "default",
        parts: [{ type: "text", text: "Exercise elicitation." }],
      }).outputs,
    );
    assert.equal(outputs.length, 4);
    await opened.close({ reason: "idle" });
  }

  const rejected = await openElicitationSession(
    textCapabilities,
    structuredRequest,
  );
  await assert.rejects(
    async () => (collectOutputs(
      rejected.startTurn({
        turnId: parseAgentTurnId("contract-structured-rejected"),
        interactionMode: "default",
        parts: [{ type: "text", text: "Exercise elicitation rejection." }],
      }).outputs,
    )),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "output_capability_mismatch",
  );
  await rejected.close({ reason: "contract_rejected" });
});

test("session validation rejects unknown operation discriminants", async () => {
  for (const malformedPort of [
    { interruption: { kind: "unknown" } as never },
    { steering: { kind: "unknown" } as never },
    { configuration: { kind: "unknown" } as never },
  ]) {
    const validated = validateAgentProviderAdapter(
      capabilities,
      adapter((input) => {
        const opened = session(malformedPort);
        input.onBindingCreated(opened.binding);
        return opened;
      }),
    );

    await assert.rejects(
      async () =>
        validated.createSession({
          sessionId,
          workingDirectory: "/host/session",
          configuration,
          onBindingCreated: () => undefined,
        }),
      (error: unknown) =>
        error instanceof AgentProviderContractError &&
        error.code === "invalid_session",
    );
  }
});

test("validated sessions reject cross-session output and malformed turn ordering", async () => {
  const wrongSession = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* (turnInput) {
          yield createAgentEventOutput({
            protocolVersion: 14,
            type: "turn.started",
            sessionId: "another-session",
            turnId: turnInput.turnId,
            occurredAt: "2026-08-04T00:00:00.000Z",
            payload: {},
          });
        }),
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await wrongSession.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  await assert.rejects(
    async () => {
      for await (const _output of opened.startTurn({
        turnId: parseAgentTurnId("contract-turn"),
        interactionMode: "default",
        parts: [{ type: "text", text: "Run." }],
      }).outputs) {
        // Consume the validated stream.
      }
    },
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "output_session_mismatch",
  );
});

test("provider retry preserves turn ownership and output backpressure until one successful completion", async () => {
  const turnId = parseAgentTurnId("contract-provider-retry-success");
  const occurredAt = parseAgentIsoDateTime("2026-10-11T00:00:00.000Z");
  let providerRuns = 0;
  let producedOutputs = 0;
  const validated = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* () {
          providerRuns += 1;
          for (const output of [
            createAgentEventOutput({
              ...eventBase(turnId, occurredAt),
              type: "turn.started",
              payload: {},
            }),
            retryingOutput(turnId, occurredAt),
            createAgentEventOutput({
              ...eventBase(turnId, occurredAt),
              type: "turn.completed",
              payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
            }),
          ]) {
            producedOutputs += 1;
            yield output;
          }
        }),
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const iterator = opened.startTurn({
    turnId,
    interactionMode: "default",
    parts: [{ type: "text", text: "Exercise a provider-managed retry." }],
  }).outputs[Symbol.asyncIterator]();
  const outputs = [(await iterator.next()).value, (await iterator.next()).value];
  assert.deepEqual(outputs.map((output) => output.kind === "event" ? output.event.type : output.kind), [
    "turn.started",
    "runtime.retrying",
  ]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(producedOutputs, 2, "The provider cannot advance beyond an unconsumed retry output.");
  await assert.rejects(
    async () => (collectOutputs(opened.startTurn({
      turnId: parseAgentTurnId("contract-concurrent-provider-retry"),
      interactionMode: "default",
      parts: [{ type: "text", text: "Do not start while the provider is retrying." }],
    }).outputs)),
    (error: unknown) => error instanceof AgentProviderContractError && error.code === "concurrent_turn",
  );
  const completion = await iterator.next();
  assert.equal(completion.done, false);
  assert.equal(completion.value?.kind, "event");
  if (completion.value?.kind === "event") {
    assert.equal(completion.value.event.type, "turn.completed");
    if (completion.value.event.type === "turn.completed") {
      assert.equal(completion.value.event.payload.outcome, "completed");
    }
  }
  assert.equal((await iterator.next()).done, true);
  assert.equal(producedOutputs, 3);
  assert.equal(providerRuns, 1, "Provider-owned retry must never redelegate the turn.");
  await opened.close({ reason: "idle" });
});

test("provider retry does not clear a pending request or prevent its continuation", async () => {
  const turnId = parseAgentTurnId("contract-retry-pending-request");
  const occurredAt = parseAgentIsoDateTime("2026-10-11T00:00:00.000Z");
  const request = approvalRequest({ requestId: parseAgentRequestId("request:retry-pending") });
  let providerRuns = 0;
  const resolutions: string[] = [];
  const validated = validateAgentProviderAdapter(
    requestCapabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* () {
          providerRuns += 1;
          yield createAgentEventOutput({
            ...eventBase(turnId, occurredAt),
            type: "turn.started",
            payload: {},
          });
          yield* waitingForRequestOutputs({ turnId, request, occurredAt });
          yield retryingOutput(turnId, occurredAt);
        }, async function* ({ resolution }) {
          resolutions.push(resolution.requestId);
          yield createAgentEventOutput({
            ...eventBase(turnId, occurredAt),
            type: "turn.state_changed",
            payload: { state: "running" },
          });
          yield retryingOutput(turnId, occurredAt);
          yield createAgentEventOutput({
            ...eventBase(turnId, occurredAt),
            type: "turn.completed",
            payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
          });
        }),

      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const execution = opened.startTurn({
    turnId,
    interactionMode: "default",
    parts: [{ type: "text", text: "Open a request and report provider retry." }],
  });
const outputs = await collectToRequest(execution);
  const lastOutput = outputs.at(-1);
  assert.equal(lastOutput?.kind === "event" ? lastOutput.event.type : null, "turn.state_changed");
  await assert.rejects(
    async () => (collectOutputs(opened.startTurn({
      turnId: parseAgentTurnId("contract-after-retry-pending"),
      interactionMode: "default",
      parts: [{ type: "text", text: "The existing request still needs resolution." }],
    }).outputs)),
    (error: unknown) => error instanceof AgentProviderContractError && error.code === "concurrent_turn",
  );
  const continued = await resolveAndCollectTurn(execution, { resolution: allowOnceResolution(request.requestId) });
  assert.deepEqual(continued.map((output) => output.kind === "event" ? output.event.type : output.kind), [
    "runtime.retrying",
    "turn.state_changed",
    "runtime.retrying",
    "turn.completed",
  ]);
  assert.deepEqual(resolutions, [request.requestId]);
  assert.equal(providerRuns, 1);
  await opened.close({ reason: "idle" });
});

test("provider retries before turn start or after completion retire the validated session", async (context) => {
  const occurredAt = parseAgentIsoDateTime("2026-10-11T00:00:00.000Z");
  for (const placement of ["before_start", "after_completion"] as const) {
    await context.test(placement, async () => {
      const turnId = parseAgentTurnId(`contract-retry-${placement}`);
      let providerRuns = 0;
      const validated = validateAgentProviderAdapter(capabilities, adapter((input) => {
        const opened = session({
          startTurn: fixtureTurn(async function* () {
            providerRuns += 1;
            if (placement === "after_completion") {
              yield createAgentEventOutput({ ...eventBase(turnId, occurredAt), type: "turn.started", payload: {} });
              yield createAgentEventOutput({ ...eventBase(turnId, occurredAt), type: "turn.completed", payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" } });
            }
            yield retryingOutput(turnId, occurredAt);
          }),
        });
        input.onBindingCreated(opened.binding);
        return opened;
      }));
      const opened = await validated.createSession({ sessionId, workingDirectory: "/host/session", configuration, onBindingCreated: () => undefined });
      const run = async () => collectOutputs(opened.startTurn({ turnId, interactionMode: "default", parts: [{ type: "text", text: "Reject retry outside an active turn." }] }).outputs);
      await assert.rejects(run, (error: unknown) =>
        error instanceof AgentProviderContractError && error.code === "invalid_turn_sequence"
        && error.message === (placement === "before_start" ? "Provider emitted turn data before turn.started." : "Provider emitted an event after turn completion."));
      await assert.rejects(run, (error: unknown) => error instanceof AgentProviderContractError && error.code === "session_unusable");
      assert.equal(providerRuns, 1);
      await opened.close({ reason: "contract_rejected" });
    });
  }
});

test("run delegation observation follows validated prechecks and precedes the candidate port", async () => {
  const boundaries: string[] = [];
  const validated = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* (turnInput) {
          boundaries.push("candidate");
          assert.equal(turnInput.onProviderExecutionStarted, undefined);
          assert.equal(turnInput.interactionMode, "default");
          yield createAgentEventOutput({
            ...eventBase(
              turnInput.turnId,
              parseAgentIsoDateTime("2026-08-04T00:00:00.000Z"),
            ),
            type: "turn.started",
            payload: {},
          });
          yield createAgentEventOutput({
            ...eventBase(
              turnInput.turnId,
              parseAgentIsoDateTime("2026-08-04T00:00:01.000Z"),
            ),
            type: "turn.completed",
            payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
          });
        }),
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const aborted = new AbortController();
  aborted.abort(new DOMException("Turn aborted.", "AbortError"));

  await assert.rejects(
    async () => (collectOutputs(opened.startTurn({
      turnId: parseAgentTurnId("contract-pre-delegation-abort"),
      interactionMode: "default",
      parts: [{ type: "text", text: "Do not delegate this turn." }],
      signal: aborted.signal,
      onProviderExecutionStarted: () => boundaries.push("delegated"),
    }).outputs)),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(boundaries.length, 0);

  await assert.rejects(
    async () => (collectOutputs(opened.startTurn({
      turnId: parseAgentTurnId("contract-missing-interaction-mode"),
      parts: [{ type: "text", text: "Reject missing mode." }],
      onProviderExecutionStarted: () => boundaries.push("delegated"),
    } as unknown as Parameters<typeof opened.startTurn>[0]).outputs)),
    TypeError,
  );
  assert.equal(boundaries.length, 0);

  await assert.rejects(
    async () => (collectOutputs(opened.startTurn({
      turnId: parseAgentTurnId("contract-unsupported-interaction-mode"),
      interactionMode: "plan",
      parts: [{ type: "text", text: "Reject unsupported mode." }],
      onProviderExecutionStarted: () => boundaries.push("delegated"),
    }).outputs)),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "input_capability_mismatch" &&
      error.message.includes("plan turn interaction mode"),
  );
  assert.equal(boundaries.length, 0);

  await collectOutputs(opened.startTurn({
    turnId: parseAgentTurnId("contract-delegated-turn"),
    interactionMode: "default",
    parts: [{ type: "text", text: "Delegate this turn." }],
    onProviderExecutionStarted: () => boundaries.push("delegated"),
  }).outputs);
  assert.deepEqual(boundaries, ["delegated", "candidate"]);
  await opened.close({ reason: "idle" });
});

test("an incomplete provider stream makes its validated session unusable", async () => {
  const turnId = parseAgentTurnId("contract-failed-stream-turn");
  const request = approvalRequest({
    requestId: parseAgentRequestId("request:failed-stream"),
    title: "Failed provider operation",
  });
  let closeCount = 0;
  const validated = validateAgentProviderAdapter(
    requestCapabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* () {
          yield createAgentEventOutput({
            ...eventBase(
              turnId,
              parseAgentIsoDateTime("2026-08-04T00:00:00.000Z"),
            ),
            type: "turn.started",
            payload: {},
          });
          yield createAgentEventOutput({
            ...eventBase(
              turnId,
              parseAgentIsoDateTime("2026-08-04T00:00:01.000Z"),
            ),
            type: "item.started",
            payload: {
              itemId: request.subject.kind === "plan"
                ? parseAgentItemId("item:failed-stream-fallback")
                : request.subject.itemId,
              itemKind: "unknown",
              status: "in_progress",
            },
          });
          yield createAgentEventOutput({
            ...eventBase(
              turnId,
              parseAgentIsoDateTime("2026-08-04T00:00:01.000Z"),
            ),
            type: "request.opened",
            payload: { request },
          });
          throw new Error("provider stream failed");
        }),
        close: async () => {
          closeCount += 1;
        },
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });

  await assert.rejects(async () => {
    for await (const _output of opened.startTurn({
      turnId,
      interactionMode: "default",
      parts: [{ type: "text", text: "Run." }],
    }).outputs) {
      // Consume through the provider failure.
    }
  }, /provider stream failed/u);
  await assert.rejects(
    async () => {
      for await (const _output of opened.startTurn({
        turnId: parseAgentTurnId("contract-after-failed-stream"),
        interactionMode: "default",
        parts: [{ type: "text", text: "Run again." }],
      }).outputs) {
        // The unusable session must reject before delegation.
      }
    },
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "session_unusable",
  );
  await opened.close({ reason: "error" });
  assert.equal(closeCount, 1);
});

test("a failed close quarantines the session while close remains retryable", async () => {
  let closeCount = 0;
  let runCount = 0;
  const validated = validateAgentProviderAdapter(
    capabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* () {
          runCount += 1;
        }),
        close: () => {
          closeCount += 1;
          if (closeCount === 1) throw new Error("provider close failed");
        },
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });

  await assert.rejects(
    async () => opened.close({ reason: "error" }),
    /provider close failed/u,
  );
  await assert.rejects(
    async () => {
      for await (const _output of opened.startTurn({
        turnId: parseAgentTurnId("contract-after-failed-close"),
        interactionMode: "default",
        parts: [{ type: "text", text: "Run after failed close." }],
      }).outputs) {
        // The unusable session must reject before provider delegation.
      }
    },
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "session_unusable",
  );
  assert.equal(runCount, 0);

  await opened.close({ reason: "error" });
  await opened.close({ reason: "error" });
  assert.equal(closeCount, 2);
});

test("run input enforces every structured image capability before provider delegation", async () => {
  const imageCapabilities = parseAgentCapabilities({
    ...capabilities,
    input: {
      contentReferences: { kind: "unsupported" as const },
      text: true,
      images: {
        kind: "supported",
        sourceKinds: ["local_file"],
        mediaTypes: ["image/png", "image/jpeg"],
        maxImages: 2,
        maxBytesPerImage: 10,
        maxTotalBytes: 15,
        maxWidthPixels: 10,
        maxHeightPixels: 10,
        maxPixelsPerImage: 64,
        supportsImageOnly: false,
      },
    },
  });
  let delegated = 0;
  let observedStarted = 0;
  const baseSession = session();
  const validated = validateAgentProviderAdapter(
    imageCapabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* (turnInput) {
          delegated += 1;
          yield* baseSession.startTurn(turnInput).outputs;
        }),
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const localImage = {
    type: "image" as const,
    source: {
      type: "local_file" as const,
      path: "/run/agenai/input.png",
      mediaType: "image/png" as const,
      byteSize: 8,
      widthPixels: 8,
      heightPixels: 8,
      sha256: "a".repeat(64),
    },
  };
  const invalidInputs = [
    { parts: [localImage] },
    {
      parts: [
        { type: "text" as const, text: " \t " },
        localImage,
      ],
    },
    {
      parts: [
        { type: "text" as const, text: "Inspect." },
        {
          type: "image" as const,
          source: {
            type: "url" as const,
            url: "https://example.com/image.png",
            mediaType: "image/png" as const,
            byteSize: 8,
            widthPixels: 8,
            heightPixels: 8,
          },
        },
      ],
    },
    {
      parts: [
        { type: "text" as const, text: "Inspect." },
        { ...localImage, source: { ...localImage.source, mediaType: "image/webp" as const } },
      ],
    },
    {
      parts: [
        { type: "text" as const, text: "Inspect." },
        { ...localImage, source: { ...localImage.source, byteSize: 11 } },
      ],
    },
    {
      parts: [
        { type: "text" as const, text: "Inspect." },
        localImage,
        { ...localImage, source: { ...localImage.source, path: "/run/agenai/input-2.png" } },
      ],
    },
    {
      parts: [
        { type: "text" as const, text: "Inspect." },
        { ...localImage, source: { ...localImage.source, widthPixels: 11 } },
      ],
    },
    {
      parts: [
        { type: "text" as const, text: "Inspect." },
        { ...localImage, source: { ...localImage.source, widthPixels: 9 } },
      ],
    },
    {
      parts: [
        { type: "text" as const, text: "Inspect." },
        localImage,
        { ...localImage, source: { ...localImage.source, path: "/run/agenai/input-2.png", byteSize: 1 } },
        { ...localImage, source: { ...localImage.source, path: "/run/agenai/input-3.png", byteSize: 1 } },
      ],
    },
  ] as const;

  for (const [index, invalidInput] of invalidInputs.entries()) {
    await assert.rejects(
      async () => (collectOutputs(opened.startTurn({
        turnId: parseAgentTurnId(`image-invalid:${index}`),
        interactionMode: "default",
        parts: invalidInput.parts,
        onProviderExecutionStarted: () => {
          observedStarted += 1;
        },
      }).outputs)),
      (error: unknown) =>
        error instanceof AgentProviderContractError &&
        error.code === "input_capability_mismatch",
    );
  }
  assert.equal(delegated, 0);
  assert.equal(observedStarted, 0);

  const outputs = await collectOutputs(opened.startTurn({
    turnId: parseAgentTurnId("image-valid"),
    interactionMode: "default",
    parts: [{ type: "text", text: "Inspect." }, localImage],
    onProviderExecutionStarted: () => {
      observedStarted += 1;
    },
  }).outputs);
  assert.equal(outputs.length, 2);
  assert.equal(delegated, 1);
  assert.equal(observedStarted, 1);
});

test("steering validates canonical content, capabilities, aborts, and active-turn identity", async () => {
  let delegated: AgentProviderSteerTurnInput | null = null;
  const validated = validateAgentProviderAdapter(
    steeringCapabilities,
    adapter((input) => {
      const opened = session({
        steering: {
          kind: "supported",
          steerTurn: async (steeringInput) => {
            delegated = steeringInput;
            return { status: "delivered" };
          },
        },
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const steering = opened.steering;
  assert.equal(steering.kind, "supported");
  if (steering.kind !== "supported") return;
  const turnId = parseAgentTurnId("contract-steering-turn");
  const iterator = opened
    .startTurn({
      turnId,
      interactionMode: "default",
      parts: [{ type: "text", text: "Run." }],
    }).outputs
    [Symbol.asyncIterator]();
  await iterator.next();

  await assert.rejects(
    async () => (Promise.resolve(
      steering.steerTurn({
        turnId,
        parts: [],
      }),
    )),
    TypeError,
  );
  assert.equal(delegated, null);

  await assert.rejects(
    async () => (Promise.resolve(
      steering.steerTurn({
        turnId,
        parts: [
          {
            type: "image",
            source: {
              type: "url",
              url: "https://example.com/image.png",
              mediaType: "image/png",
              byteSize: 128,
              widthPixels: 16,
              heightPixels: 8,
            },
          },
        ],
      }),
    )),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "input_capability_mismatch",
  );
  assert.equal(delegated, null);

  await assert.rejects(
    async () => steering.steerTurn({
      turnId,
      parts: Array.from({ length: 17 }, () => ({
        type: "text" as const,
        text: "x".repeat(64_000),
      })),
    }),
    TypeError,
  );
  assert.equal(delegated, null);
  assert.equal(AGENT_PROTOCOL_TURN_INPUT_CONTENT_BYTES_LIMIT, 1_064_960);

  const aborted = new AbortController();
  aborted.abort(new DOMException("Steering aborted.", "AbortError"));
  await assert.rejects(
    async () => steering.steerTurn({
      turnId,
      parts: [{ type: "text", text: "Do not deliver this." }],
      signal: aborted.signal,
    }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(delegated, null);

  await assert.rejects(
    async () => steering.steerTurn({
      turnId: parseAgentTurnId("contract-another-turn"),
      parts: [{ type: "text", text: "Wrong turn." }],
    }),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "active_turn_mismatch",
  );

  assert.deepEqual(
    await steering.steerTurn({
      turnId,
      parts: [{ type: "text", text: "Use Postgres instead." }],
      summary: "Change persistence",
    }),
    { status: "delivered" },
  );
  assert.deepEqual(delegated, {
    turnId,
    parts: [{ type: "text", text: "Use Postgres instead." }],
    summary: "Change persistence",
  });
  await iterator.next();
  await iterator.next();
});

test("steering preserves definitive rejection and delivery uncertainty exactly", async () => {
  const results: readonly AgentTurnSteeringResult[] = [
    {
      status: "rejected",
      error: {
        category: "unknown",
        code: "provider_rejected",
        message: "The active turn no longer accepts input.",
        recovery: { kind: "unknown" },
      },
    },
    {
      status: "delivery_uncertain",
      error: {
        category: "transport",
        code: "receipt_lost",
        message: "The provider receipt was lost after dispatch.",
        recovery: { kind: "unknown" },
      },
    },
  ];

  for (const expected of results) {
    const validated = validateAgentProviderAdapter(
      steeringCapabilities,
      adapter((input) => {
        const opened = session({
          steering: {
            kind: "supported",
            steerTurn: async () => expected,
          },
        });
        input.onBindingCreated(opened.binding);
        return opened;
      }),
    );
    const opened = await validated.createSession({
      sessionId,
      workingDirectory: "/host/session",
      configuration,
      onBindingCreated: () => undefined,
    });
    const steering = opened.steering;
    assert.equal(steering.kind, "supported");
    if (steering.kind !== "supported") continue;
    const turnId = parseAgentTurnId(`contract-${expected.status}`);
    const iterator = opened.startTurn({
      turnId,
      interactionMode: "default",
      parts: [{ type: "text", text: "Run." }],
    }).outputs[Symbol.asyncIterator]();
    await iterator.next();
    assert.deepEqual(
      await steering.steerTurn({
        turnId,
        parts: [{ type: "text", text: "Additional input." }],
      }),
      expected,
    );
    await iterator.next();
    await iterator.next();
    const next = async () => collectOutputs(opened.startTurn({
      turnId: parseAgentTurnId(`after-${expected.status}`),
      interactionMode: "default",
      parts: [{ type: "text", text: "Another turn." }],
    }).outputs);
    if (expected.status === "delivery_uncertain") {
      await assert.rejects(next, (error: unknown) =>
        error instanceof AgentProviderContractError && error.code === "session_unusable");
    } else {
      assert.equal((await next()).length, 2);
    }
  }
});

test("steering rejects malformed receipts and provider-owned outputs", async () => {
  const malformedResults = [
    { status: "delivered", outputs: [] },
    { status: "delivered", error: { category: "unknown", code: "x", message: "x", recovery: { kind: "unknown" } } },
    { status: "rejected" },
    { status: "delivery_uncertain", error: { category: "unknown", code: "", message: "x", recovery: { kind: "unknown" } } },
    { status: "completed" },
  ] as const;

  for (const [index, malformed] of malformedResults.entries()) {
    const validated = validateAgentProviderAdapter(
      steeringCapabilities,
      adapter((input) => {
        const opened = session({
          steering: {
            kind: "supported",
            steerTurn: async () => malformed as never,
          },
        });
        input.onBindingCreated(opened.binding);
        return opened;
      }),
    );
    const opened = await validated.createSession({
      sessionId,
      workingDirectory: "/host/session",
      configuration,
      onBindingCreated: () => undefined,
    });
    const steering = opened.steering;
    assert.equal(steering.kind, "supported");
    if (steering.kind !== "supported") continue;
    const turnId = parseAgentTurnId(`contract-malformed-steering-${index}`);
    const iterator = opened.startTurn({
      turnId,
      interactionMode: "default",
      parts: [{ type: "text", text: "Run." }],
    }).outputs[Symbol.asyncIterator]();
    await iterator.next();
    await assert.rejects(
      async () => steering.steerTurn({
        turnId,
        parts: [{ type: "text", text: "Steer." }],
      }),
      (error: unknown) =>
        error instanceof AgentProviderDelegatedOperationError &&
        error.operation === "steer_turn" &&
        error.providerExecution === "started" &&
        error.cause instanceof AgentProviderContractError &&
        error.cause.code === "invalid_operation_result",
    );
    await iterator.return?.();
  }
});

test("validated sessions track sequential requests from one turn", async () => {
  const turnId = parseAgentTurnId("contract-sequential-turn");
  const startedAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const continuedAt = parseAgentIsoDateTime("2026-08-04T00:00:01.000Z");
  const completedAt = parseAgentIsoDateTime("2026-08-04T00:00:02.000Z");
  const firstRequestId = parseAgentRequestId("request:first");
  const secondRequestId = parseAgentRequestId("request:second");
  const firstRequest = approvalRequest({
    requestId: firstRequestId,
    title: "First operation",
  });
  const secondRequest = approvalRequest({
    requestId: secondRequestId,
    title: "Second operation",
  });
  let delegatedSecondResolution = false;
  const validated = validateAgentProviderAdapter(
    requestCapabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* () {
          yield createAgentEventOutput({
            ...eventBase(turnId, startedAt),
            type: "turn.started",
            payload: {},
          });
          yield* waitingForRequestOutputs({
            turnId,
            request: firstRequest,
            occurredAt: startedAt,
          });
        }, async function* ({ resolution }) {
          if (resolution.requestId === firstRequestId) {
            yield* waitingForRequestOutputs({
              turnId,
              request: secondRequest,
              occurredAt: continuedAt,
            });
            return;
          }
          delegatedSecondResolution = true;
          yield* completedTurnOutputs(turnId, completedAt);
        }),

      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const execution = opened.startTurn({ turnId, interactionMode: "default",
    parts: [{ type: "text", text: "Run sequential operations." }] });
  await collectToRequest(execution);

  const firstOutputs = await resolveAndCollectTurn(execution, {
      resolution: allowOnceResolution(firstRequestId),
    });
  const firstFinalOutput = firstOutputs.at(-1);
  assert.equal(
    firstFinalOutput?.kind === "event" ? firstFinalOutput.event.type : null,
    "turn.state_changed",
  );

  const secondOutputs = await resolveAndCollectTurn(execution, {
      resolution: allowOnceResolution(secondRequestId),
    });
  const secondFinalOutput = secondOutputs.at(-1);
  assert.equal(
    secondFinalOutput?.kind === "event" ? secondFinalOutput.event.type : null,
    "turn.completed",
  );
  assert.equal(delegatedSecondResolution, true);
});

test("steering remains active while a request continuation executes", async () => {
  const turnId = parseAgentTurnId("contract-steered-continuation-turn");
  const occurredAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const request = approvalRequest({
    requestId: parseAgentRequestId("request:steered-continuation"),
    title: "Continuation",
  });
  let markContinuationStarted!: () => void;
  const continuationStarted = new Promise<void>((resolve) => {
    markContinuationStarted = resolve;
  });
  let releaseContinuation!: () => void;
  const continuationReleased = new Promise<void>((resolve) => {
    releaseContinuation = resolve;
  });
  let releaseSteering!: () => void;
  const steeringReleased = new Promise<void>((resolve) => {
    releaseSteering = resolve;
  });
  let delegatedSteering: AgentProviderSteerTurnInput | null = null;
  const validated = validateAgentProviderAdapter(
    parseAgentCapabilities({
      ...requestCapabilities,
      turns: {
        structuredOutput: { kind: "unsupported" },
        interactionModes: ["default"],
        interrupt: false,
        steer: {
          kind: "supported",
          input: {
            contentReferences: { kind: "unsupported" as const }, text: true, images: { kind: "unsupported" } },
        },
      },
    }),
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* () {
          yield createAgentEventOutput({
            ...eventBase(turnId, occurredAt),
            type: "turn.started",
            payload: {},
          });
          yield* waitingForRequestOutputs({ turnId, request, occurredAt });
        }, async function* () {
          yield createAgentEventOutput({
            ...eventBase(turnId, occurredAt),
            type: "turn.state_changed",
            payload: { state: "running" },
          });
          markContinuationStarted();
          await continuationReleased;
          yield createAgentEventOutput({
            ...eventBase(turnId, occurredAt),
            type: "turn.completed",
            payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
          });
        }),

        steering: {
          kind: "supported",
          steerTurn: async (steeringInput) => {
            delegatedSteering = steeringInput;
            await steeringReleased;
            return { status: "delivered" };
          },
        },
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const execution = opened.startTurn({
      turnId,
      interactionMode: "default",
      parts: [{ type: "text", text: "Open a request." }],
    });
await collectToRequest(execution);

  let continuationSettled = false;
  const continuation = resolveAndCollectTurn(execution, {
      resolution: allowOnceResolution(request.requestId),
    }).then((outputs) => {
    continuationSettled = true;
    return outputs;
  });
  await continuationStarted;
  assert.equal(opened.steering.kind, "supported");
  if (opened.steering.kind !== "supported") return;
  const steering = opened.steering.steerTurn({
    turnId,
    parts: [{ type: "text", text: "Also run the integration tests." }],
  });
  releaseContinuation();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(continuationSettled, false);
  releaseSteering();

  assert.deepEqual(await steering, { status: "delivered" });
  assert.equal((await continuation).at(-1)?.kind, "event");
  assert.deepEqual(delegatedSteering, {
    turnId,
    parts: [{ type: "text", text: "Also run the integration tests." }],
  });
});

test("validated sessions reject request IDs reused after resolution", async () => {
  const firstTurnId = parseAgentTurnId("contract-request-reuse-first-turn");
  const secondTurnId = parseAgentTurnId("contract-request-reuse-second-turn");
  const occurredAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const request = approvalRequest({
    requestId: parseAgentRequestId("request:reused"),
    title: "Operation",
  });
  const validated = validateAgentProviderAdapter(
    requestCapabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* ({ turnId }) {
          yield createAgentEventOutput({
            ...eventBase(turnId, occurredAt),
            type: "turn.started",
            payload: {},
          });
          yield* waitingForRequestOutputs({ turnId, request, occurredAt });
        }, async function* () {
          yield* completedTurnOutputs(firstTurnId, occurredAt);
        }),

      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });

  const execution = opened.startTurn({
      turnId: firstTurnId,
      interactionMode: "default",
      parts: [{ type: "text", text: "Run the first operation." }],
    });
await collectToRequest(execution);
  await resolveAndCollectTurn(execution, {
      resolution: allowOnceResolution(request.requestId),
    });

  await assert.rejects(
    async () => (collectOutputs(
      opened.startTurn({
        turnId: secondTurnId,
        interactionMode: "default",
        parts: [{ type: "text", text: "Run the second operation." }],
      }).outputs,
    )),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "invalid_turn_sequence",
  );
});

test("an incomplete request continuation makes its session unusable", async () => {
  const turnId = parseAgentTurnId("contract-incomplete-continuation-turn");
  const occurredAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  const request = approvalRequest({
    requestId: parseAgentRequestId("request:incomplete-continuation"),
    title: "Incomplete continuation",
  });
  let resolutionCount = 0;
  const validated = validateAgentProviderAdapter(
    requestCapabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* () {
          yield createAgentEventOutput({
            ...eventBase(turnId, occurredAt),
            type: "turn.started",
            payload: {},
          });
          yield* waitingForRequestOutputs({ turnId, request, occurredAt });
        }, async function* () {
          resolutionCount += 1;
        }),

      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const execution = opened.startTurn({
      turnId,
      interactionMode: "default",
      parts: [{ type: "text", text: "Open a request." }],
    });
await collectToRequest(execution);
  const resolution = allowOnceResolution(request.requestId);

  await assert.rejects(
    async () => (resolveAndCollectTurn(execution, { resolution })),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "invalid_turn_sequence",
  );
  await assert.rejects(
    async () => (resolveAndCollectTurn(execution, { resolution })),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "session_unusable",
  );
  assert.equal(resolutionCount, 1);
});

test("concurrent steering settles before the original run closes and owns no outputs", async () => {
  const activeTurnId = parseAgentTurnId("contract-steering-race-turn");
  const nextTurnId = parseAgentTurnId("contract-after-steering-race-turn");
  const occurredAt = parseAgentIsoDateTime("2026-08-04T00:00:00.000Z");
  let markStreamStarted!: () => void;
  const streamStarted = new Promise<void>((resolve) => {
    markStreamStarted = resolve;
  });
  let releaseStream!: () => void;
  const streamReleased = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  let markProviderTerminal!: () => void;
  const providerTerminal = new Promise<void>((resolve) => {
    markProviderTerminal = resolve;
  });
  let releaseSteeringResult!: () => void;
  const steeringResultReleased = new Promise<void>((resolve) => {
    releaseSteeringResult = resolve;
  });
  let steeringCallCount = 0;
  const validated = validateAgentProviderAdapter(
    steeringCapabilities,
    adapter((input) => {
      const opened = session({
        startTurn: fixtureTurn(async function* ({ turnId }) {
          yield createAgentEventOutput({
            ...eventBase(turnId, occurredAt),
            type: "turn.started",
            payload: {},
          });
          if (turnId === activeTurnId) {
            markStreamStarted();
            await streamReleased;
            yield createAgentEventOutput({
              ...eventBase(turnId, occurredAt),
              type: "turn.completed",
              payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
            });
            markProviderTerminal();
            return;
          }
          yield createAgentEventOutput({
            ...eventBase(turnId, occurredAt),
            type: "turn.completed",
            payload: { structuredOutput: { kind: "not_requested" }, outcome: "completed" },
          });
        }),
        steering: {
          kind: "supported",
          steerTurn: async () => {
            steeringCallCount += 1;
            releaseStream();
            await providerTerminal;
            await steeringResultReleased;
            return { status: "delivered" };
          },
        },
      });
      input.onBindingCreated(opened.binding);
      return opened;
    }),
  );
  const opened = await validated.createSession({
    sessionId,
    workingDirectory: "/host/session",
    configuration,
    onBindingCreated: () => undefined,
  });
  const activeOutputsPromise = collectOutputs(
    opened.startTurn({
      turnId: activeTurnId,
      interactionMode: "default",
      parts: [{ type: "text", text: "Keep this turn active." }],
    }).outputs,
  );
  let runSettled = false;
  void activeOutputsPromise.then(() => {
    runSettled = true;
  });
  await streamStarted;
  const steering = opened.steering;
  assert.equal(steering.kind, "supported");
  if (steering.kind !== "supported") return;

  const steeringResultPromise = steering.steerTurn({
    turnId: activeTurnId,
    parts: [{ type: "text", text: "Finish with the integration tests." }],
  });
  await providerTerminal;
  assert.equal(runSettled, false);
  releaseSteeringResult();
  assert.deepEqual(await steeringResultPromise, { status: "delivered" });
  assert.equal((await activeOutputsPromise).length, 2);
  assert.equal(steeringCallCount, 1);

  await assert.rejects(
    async () => steering.steerTurn({
      turnId: activeTurnId,
      parts: [{ type: "text", text: "This turn is already terminal." }],
    }),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "active_turn_mismatch",
  );
  assert.equal(steeringCallCount, 1);

  await collectOutputs(
    opened.startTurn({
      turnId: nextTurnId,
      interactionMode: "default",
      parts: [{ type: "text", text: "Continue in the same session." }],
    }).outputs,
  );
});

test("authentication validates the declared flow and opaque attempt inputs before provider delegation", async () => {
  let startCount = 0;
  let cancelCount = 0;
  const validated = validateAgentProviderAdapter(authenticationCapabilities, {
    ...adapter(() => session()),
    authentication: {
      kind: "supported",
      start: async function* (input) {
        startCount += 1;
        yield createAgentAuthenticationOutput({
          attemptId: input.attemptId,
          status: "completed",
          occurredAt: "2026-08-04T00:00:00.000Z",
        });
      },
      cancel: async () => {
        cancelCount += 1;
        return { status: "completed" };
      },
    },
  });
  assert.equal(validated.authentication.kind, "supported");
  if (validated.authentication.kind !== "supported") return;
  const authentication = validated.authentication;

  await assert.rejects(
    async () => {
      for await (const _output of authentication.start({
        attemptId: "attempt:undeclared-flow",
        flow: "terminal",
      })) {
        // Consume the validated stream.
      }
    },
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "input_capability_mismatch",
  );
  assert.equal(startCount, 0);

  await assert.rejects(async () => {
    for await (const _output of authentication.start({
      attemptId: " invalid-attempt ",
      flow: "browser",
    })) {
      // Consume the validated stream.
    }
  }, TypeError);
  assert.equal(startCount, 0);

  const outputs = [];
  for await (const output of authentication.start({
    attemptId: "attempt:valid",
    flow: "browser",
  })) {
    outputs.push(output);
  }
  assert.equal(outputs.length, 1);
  assert.equal(startCount, 1);

  await assert.rejects(async () => {
    await authentication.cancel({
      attemptId: "attempt:valid",
      reason: "invalid" as never,
    });
  }, TypeError);
  assert.equal(cancelCount, 0);
});

test("authentication output remains correlated to its requested attempt", async () => {
  const validated = validateAgentProviderAdapter(authenticationCapabilities, {
    ...adapter(() => session()),
    authentication: {
      kind: "supported",
      start: async function* () {
        yield createAgentAuthenticationOutput({
          attemptId: "attempt:other",
          status: "completed",
          occurredAt: "2026-08-04T00:00:00.000Z",
        });
      },
      cancel: async () => ({
        status: "canceled",
        outputs: [
          createAgentAuthenticationOutput({
            attemptId: "attempt:other",
            status: "canceled",
            occurredAt: "2026-08-04T00:00:00.000Z",
          }),
        ],
      }),
    },
  });
  assert.equal(validated.authentication.kind, "supported");
  if (validated.authentication.kind !== "supported") return;
  const authentication = validated.authentication;

  await assert.rejects(
    async () => {
      for await (const _output of authentication.start({
        attemptId: "attempt:expected",
        flow: "browser",
      })) {
        // Consume the validated stream.
      }
    },
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "output_authentication_attempt_mismatch",
  );
  await assert.rejects(
    async () =>
      authentication.cancel({
        attemptId: "attempt:expected",
        reason: "user_requested",
      }),
    (error: unknown) =>
      error instanceof AgentProviderContractError &&
      error.code === "output_authentication_attempt_mismatch",
  );
});

test("environment read failures preserve a healthy session's turn execution", async () => {
  const nativeFailure = new Error("Synthetic catalog failure");
  const supported = parseAgentCapabilities({
    ...capabilities,
    environment: { instance: { kind: "unsupported" }, session: { kind: "read", domains: ["content"] } },
  });
  const validated = validateAgentProviderAdapter(supported, adapter((input) => {
    const opened = session({ environment: {
      kind: "read", domains: ["content"],
      readEnvironment: async () => { throw nativeFailure; },
    } });
    input.onBindingCreated(opened.binding);
    return opened;
  }));
  const opened = await validated.createSession({ sessionId, workingDirectory: "/host/session", configuration, onBindingCreated: () => undefined });
  if (opened.environment.kind !== "read") throw new Error("Expected environment read port.");
  const environment = opened.environment;
  await assert.rejects(async () => (environment.readEnvironment({ environmentId: parseAgentEnvironmentId("healthy-session-environment"), signal: new AbortController().signal })), (error) => error === nativeFailure);
  const output = await collectOutputs(opened.startTurn({ turnId: parseAgentTurnId("after-metadata-failure"), interactionMode: "default", parts: [{ type: "text", text: "Continue." }] }).outputs);
  assert.equal(output.length, 2);
  await opened.close({ reason: "shutdown" });
});

test("content reference capability is checked before provider delegation and preserves exact accepted input", async () => {
  const part = parseAgentContentReferenceInputPart({ type: "content_reference", environmentId: "environment:a", environmentRevision: 1, contentCatalogRevision: 2, contentId: "content:a", contentRevision: 3 });
  for (const supported of [false, true]) {
    let received: readonly unknown[] | undefined;
    const selected = parseAgentCapabilities({ ...capabilities, input: { ...capabilities.input, contentReferences: supported ? { kind: "supported", maxReferences: 1, arguments: false, textFormats: { prompt: "unrestricted", arguments: "unrestricted" } } : { kind: "unsupported" } } });
    const validated = validateAgentProviderAdapter(selected, adapter((input) => {
      const base = session();
      const opened = session({ startTurn: fixtureTurn(async function* (turn) {
        received = turn.parts;
        yield* base.startTurn(turn).outputs;
      }) });
      input.onBindingCreated(opened.binding);
      return opened;
    }));
    const opened = await validated.createSession({ sessionId, workingDirectory: "/host/session", configuration, onBindingCreated: () => undefined });
    const turn = { turnId: parseAgentTurnId("reference-capability"), interactionMode: "default" as const, parts: [part] };
    if (supported) {
      await collectOutputs(opened.startTurn(turn).outputs);
      assert.deepEqual(received, [part]);
      await assert.rejects(async () => (collectOutputs(opened.startTurn({ ...turn, turnId: parseAgentTurnId("reference-arguments"), parts: [{ ...part, arguments: "unqualified" }] }).outputs)), (error) => error instanceof AgentProviderContractError && error.code === "input_capability_mismatch");
    } else {
      await assert.rejects(async () => (collectOutputs(opened.startTurn(turn).outputs)), (error) => error instanceof AgentProviderContractError && error.code === "input_capability_mismatch");
      assert.equal(received, undefined);
    }
    await opened.close({ reason: "shutdown" });
  }
});

test("skill text restrictions reject before delegation and leave the session usable", async () => {
  const reference = parseAgentContentReferenceInputPart({ type: "content_reference", environmentId: "environment:text", environmentRevision: 1, contentCatalogRevision: 2, contentId: "content:text", contentRevision: 3 });
  let calls = 0;
  const selected = parseAgentCapabilities({ ...capabilities, input: { ...capabilities.input,
    contentReferences: { kind: "supported", maxReferences: 1, arguments: true,
      textFormats: { prompt: "literal_single_line", arguments: "single_line" } },
  } });
  const validated = validateAgentProviderAdapter(selected, adapter((input) => {
    const base = session();
    const opened = session({ startTurn: fixtureTurn(async function* (turn) { calls += 1; yield* base.startTurn(turn).outputs; }) });
    input.onBindingCreated(opened.binding);
    return opened;
  }));
  const opened = await validated.createSession({ sessionId, workingDirectory: "/host/session", configuration, onBindingCreated: () => undefined });
  for (const parts of [
    [reference, { type: "text" as const, text: "Review:\nFocus on auth." }],
    [reference, { type: "text" as const, text: "Explain @agenai imports." }],
    [{ ...reference, arguments: "private\nargument" }],
  ]) {
    await assert.rejects(async () => (collectOutputs(opened.startTurn({ turnId: parseAgentTurnId("text-rejected"), interactionMode: "default", parts }).outputs)),
      (error) => error instanceof AgentProviderContractError && error.code === "input_capability_mismatch");
  }
  assert.equal(calls, 0);
  await collectOutputs(opened.startTurn({ turnId: parseAgentTurnId("text-corrected"), interactionMode: "default",
    parts: [{ ...reference, arguments: "@allowed-in-single-line" }, { type: "text", text: "Review authentication." }],
  }).outputs);
  assert.equal(calls, 1);
  await collectOutputs(opened.startTurn({ turnId: parseAgentTurnId("ordinary-text"), interactionMode: "default",
    parts: [{ type: "text", text: "Without a skill:\nExplain @agenai imports." }],
  }).outputs);
  assert.equal(calls, 2);
  await opened.close({ reason: "shutdown" });
});
