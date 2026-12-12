// ------------------------------------------------------------------------------------------------
//                mapperProtocolRequests.test.ts - Codex approval and input requests keep private correlation - Dependencies: mapper, resolutionCodec
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENT_ELICITATION_FIELDS_MAX_LENGTH,
  parseAgentApprovalOptionId,
  parseAgentRequestId,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentApprovalResolution,
} from "@agen-ai/agent-protocol";
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT } from "@agen-ai/agent-runtime";
import type { ProviderMappedProviderObservation } from "@agen-ai/provider-kit";

import { codexRequestId } from "../src/node/mapperEvent.js";
import { mapCodexAppServerMessage, type CodexRuntimeMappingContext } from "../src/node/mapper.js";
import type { CodexProviderRequestContext } from "../src/node/mapperTypes.js";
import type { CodexAppServerInboundMessage } from "../src/node/protocol.js";
import { codexResponsePayloadForResolution } from "../src/node/resolutionCodec.js";
import {
  REDACTING_DISPLAY,
  runtimeEventsFixture,
  WITH_REDACTING_POLICY,
  WITHOUT_DISPLAY_POLICY,
} from "./support/codexMapping.js";

const CONTEXT: CodexRuntimeMappingContext = {
  sessionId: parseAgentSessionId("codex-mapper-session"),
  turnId: parseAgentTurnId("codex-mapper-turn"),
  providerThreadId: "thread-1",
  occurredAt: "2026-07-14T12:00:00.000Z",
  workingDirectory: "/workspace",
};

function requestContext(observation: ProviderMappedProviderObservation | undefined): CodexProviderRequestContext | undefined {
  return observation?.requestContext?.data as CodexProviderRequestContext | undefined;
}

const commandApproval = (id: string, params: Readonly<Record<string, unknown>>): CodexAppServerInboundMessage =>
  ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thread-1", turnId: "turn-1", ...params } } as CodexAppServerInboundMessage);

test("Codex approval and structured-input requests keep private response correlation", () => {
  const mapped = runtimeEventsFixture().requests.map((message) => mapCodexAppServerMessage(message, CONTEXT));
  const events = mapped.flatMap(({ events }) => events);

  assert.deepEqual(events.map(({ event }) => event.type), [
    "item.started",
    "request.opened",
    "turn.state_changed",
    "request.opened",
    "turn.state_changed",
  ]);
  assert.deepEqual(mapped.map(({ pendingRequest }) => pendingRequest?.requestKey), [
    codexRequestId("item/commandExecution/requestApproval", { threadId: "thread-1", turnId: "turn-1", itemId: "command-1" }),
    codexRequestId("item/tool/requestUserInput", { threadId: "thread-1", turnId: "turn-1", itemId: "tool-1" }),
  ]);
  assert.equal(JSON.stringify(events.map(({ event }) => event.payload)).includes("secret-value"), false);
  assert.equal(JSON.stringify(events.map(({ evidence }) => evidence)).includes("secret-value"), false);
  const approvalEvidence = events[0]?.evidence?.data;
  assert.ok(approvalEvidence && typeof approvalEvidence === 'object');
  assert.equal(Object.hasOwn(approvalEvidence, "apiKey"), false);
  assert.equal(Object.hasOwn(approvalEvidence, "jsonRpcId"), true);

  const [approvalItemEvent, approvalEvent, , inputEvent] = events;
  const approval = approvalEvent?.event.type === "request.opened" && approvalEvent.event.payload.request.requestKind === "approval"
    ? approvalEvent.event.payload.request
    : undefined;
  assert.ok(approval && approval.subject.kind !== "plan");
  assert.equal(approvalItemEvent?.event.type === "item.started" ? approvalItemEvent.event.payload.itemId : null, approval.subject.itemId);
  assert.equal(approval.subject.kind, "command");
  // Codex's own decisions in Codex's order, the network amendment without an action among them.
  assert.deepEqual(approval.options.map((option) => option.optionId),
    ["accept", "acceptWithExecpolicyAmendment", "applyNetworkPolicyAmendment", "decline"]);
  const approvalRequestContext = requestContext(approvalEvent);
  assert.equal(approvalRequestContext?.providerResponseId, "approval-1");
  assert.deepEqual(approvalRequestContext?.approvalDecisions, [
    ["accept", "accept"],
    ["acceptWithExecpolicyAmendment", { entries: [
      [[], "object"], [["acceptWithExecpolicyAmendment"], "object"],
      [["acceptWithExecpolicyAmendment", "execpolicy_amendment"], "array"],
      [["acceptWithExecpolicyAmendment", "execpolicy_amendment", 0], "value", "pnpm"],
      [["acceptWithExecpolicyAmendment", "execpolicy_amendment", 1], "value", "test"],
    ] }],
    ["applyNetworkPolicyAmendment", { entries: [
      [[], "object"], [["applyNetworkPolicyAmendment"], "object"],
      [["applyNetworkPolicyAmendment", "network_policy_amendment"], "object"],
      [["applyNetworkPolicyAmendment", "network_policy_amendment", "host"], "value", "registry.npmjs.org"],
    ] }],
    ["decline", "decline"],
  ]);
  assert.equal(approvalRequestContext?.approvalCancel, "decline");

  const inputRequestContext = requestContext(inputEvent);
  assert.equal(inputRequestContext?.providerResponseId, "input-1");
  const field = inputEvent?.event.type === "request.opened" && inputEvent.event.payload.request.requestKind === "elicitation"
    ? inputEvent.event.payload.request.fields[0]
    : undefined;
  assert.ok(field?.kind === "single_select");
  assert.deepEqual(field.options.map((option) => option.label), ["AgenAI", "Demo"]);
  assert.equal(field.allowOther, true);
  assert.equal(field.required, false);
  assert.deepEqual(inputRequestContext?.freeformFieldIds, [field.fieldId]);
  assert.deepEqual(inputRequestContext?.fieldResponseIds, [[field.fieldId, "project"]]);
});

test("Codex approvals synthesize safe action context when the provider reason is absent", async (t) => {
  const requests: readonly CodexAppServerInboundMessage[] = [
    commandApproval("command-approval", { itemId: "command-1", command: "pnpm test", cwd: "/workspace/agenai" }),
    commandApproval("network-approval", { itemId: "command-2", networkApprovalContext: { host: "registry.npmjs.org", protocol: "https" } }),
    { id: "file-approval", method: "item/fileChange/requestApproval",
      params: { threadId: "thread-1", turnId: "turn-1", itemId: "file-1", grantRoot: "/workspace/agenai/services/agent-hostd" } },
    commandApproval("protected-command-approval", { itemId: "command-3", command: "vendor-cli --api-key supersecretvalue", cwd: "/workspace/agenai" }),
  ];
  const map = (context: CodexRuntimeMappingContext) => requests.map((request) => mapCodexAppServerMessage(request, context));
  const prompts = (mapped: ReturnType<typeof map>) => mapped.map(({ events }) => {
    const event = events.find(({ event }) => event.type === "request.opened")?.event;
    return event?.type === "request.opened" ? event.payload.request.prompt : null;
  });
  const synthesized = [
    "Approve command in agenai: pnpm test",
    "Approve HTTPS network access to registry.npmjs.org.",
    "Approve file changes under agenai/services/agent-hostd.",
  ];

  await t.test(WITHOUT_DISPLAY_POLICY, () => {
    assert.deepEqual(prompts(map(CONTEXT)), [...synthesized, "Approve command in agenai: vendor-cli --api-key supersecretvalue"]);
  });
  await t.test(WITH_REDACTING_POLICY, () => {
    const mapped = map({ ...CONTEXT, display: REDACTING_DISPLAY });
    assert.deepEqual(prompts(mapped), [...synthesized, "Approve a command containing protected credentials in agenai."]);
    assert.doesNotMatch(JSON.stringify(mapped.flatMap(({ events }) => events)), /supersecretvalue/u);
  });
});

test("Codex approval resolutions use only advertised neutral decisions", () => {
  const mapped = mapCodexAppServerMessage(
    commandApproval("approval-exact-decisions", { itemId: "command-exact-decisions", availableDecisions: ["accept", "decline"] }),
    CONTEXT,
  );
  const pending = mapped.pendingRequest;
  assert.ok(pending);
  const opened = mapped.events.find(({ event }) => event.type === "request.opened")?.event;
  assert.deepEqual(opened?.type === "request.opened" && opened.payload.request.requestKind === "approval"
    ? opened.payload.request.options.map((option) => option.optionId) : null, ["accept", "decline"]);
  const requestId = parseAgentRequestId(pending.requestKey);
  const selected = (optionId: string): AgentApprovalResolution =>
    ({ requestKind: "approval", requestId, disposition: "selected", optionId: parseAgentApprovalOptionId(optionId) });
  const canceled: AgentApprovalResolution = { requestKind: "approval", requestId, disposition: "canceled" };

  assert.deepEqual(codexResponsePayloadForResolution(pending, selected("accept")), { decision: "accept" });
  assert.deepEqual(codexResponsePayloadForResolution(pending, selected("decline")), { decision: "decline" });
  assert.deepEqual(codexResponsePayloadForResolution(pending, canceled), { decision: "decline" });
  assert.throws(() => codexResponsePayloadForResolution(pending, selected("acceptForSession")), /selected an unoffered option/u);
  const withoutResponses = { ...pending, providerRequestContext: { version: 1 as const, providerResponseId: pending.providerResponseId } };
  assert.throws(() => codexResponsePayloadForResolution(withoutResponses, selected("accept")), /selected an unoffered option/u);
  assert.throws(() => codexResponsePayloadForResolution(withoutResponses, canceled), /approval response context is unavailable/u);
});

test("Codex requests preserve resolution state with bounded private evidence", () => {
  const mapped = mapCodexAppServerMessage({
    id: 0,
    method: "item/tool/requestUserInput",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "tool-large-1",
      prompt: "p".repeat(3_200),
      questions: Array.from({ length: AGENT_ELICITATION_FIELDS_MAX_LENGTH }, (_, index) => ({
        id: `question-${index}`,
        question: `Question ${index} ${"q".repeat(165)}`,
        options: [`Alpha ${index}`, `Beta ${index}`],
        isOther: true,
      })),
    },
  }, CONTEXT);
  const mappedRequestEvent = mapped.events[0];
  assert.ok(mappedRequestEvent?.evidence);
  const mappedRequestContext = requestContext(mappedRequestEvent);
  assert.ok(mappedRequestContext);
  assert.equal(mappedRequestContext.providerResponseId, 0);
  assert.equal(mappedRequestEvent.evidence.category, "provider_request");
  assert.ok(mappedRequestEvent.evidence.dataBytes <= AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT);
});
