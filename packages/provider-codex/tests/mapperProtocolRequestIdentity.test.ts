// ------------------------------------------------------------------------------------------------
//                mapperProtocolRequestIdentity.test.ts - Codex request identity and malformed request rejection - Dependencies: mapper
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentSessionId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import { mapCodexAppServerMessage, type CodexRuntimeMappingContext } from "../src/node/mapper.js";
import type { CodexAppServerInboundMessage, CodexJsonRpcId } from "../src/node/protocol.js";

const CONTEXT: CodexRuntimeMappingContext = {
  sessionId: parseAgentSessionId("codex-mapper-session"),
  turnId: parseAgentTurnId("codex-mapper-turn"),
  providerThreadId: "thread-1",
  occurredAt: "2026-07-14T12:00:00.000Z",
  workingDirectory: "/workspace",
};

const commandApproval = (id: CodexJsonRpcId, params: Readonly<Record<string, unknown>>): CodexAppServerInboundMessage =>
  ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thread-1", turnId: "turn-1", ...params } } as CodexAppServerInboundMessage);

test("Codex request identity survives provider restarts without process-local id collisions", () => {
  const first = mapCodexAppServerMessage(commandApproval(0, { itemId: "command-1", reason: "Run the first command?" }), CONTEXT);
  const nextAfterRestart = mapCodexAppServerMessage(commandApproval(0, { itemId: "command-2", reason: "Run the second command?" }), CONTEXT);
  const replayWithNewProcessId = mapCodexAppServerMessage(commandApproval(7, { itemId: "command-1", reason: "Run the first command?" }), CONTEXT);

  assert.notEqual(first.pendingRequest?.requestKey, nextAfterRestart.pendingRequest?.requestKey);
  assert.equal(first.pendingRequest?.requestKey, replayWithNewProcessId.pendingRequest?.requestKey);

  const resolved = mapCodexAppServerMessage(
    { method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: 0 } },
    CONTEXT,
    { resolvedRequestKey: first.pendingRequest!.requestKey },
  );
  assert.deepEqual(resolved.events.map(({ event }) => event.type === "request.unavailable" ? event.payload : null), [
    { requestId: first.pendingRequest!.requestKey, reason: "withdrawn" },
  ]);
  assert.equal(resolved.resolvedProviderRequestId, "number:0");
});

test("Codex requests without their identity fail fast, decisions in a shape the provider cannot read still open the prompt, and failed turns emit one canonical terminal event", () => {
  for (const [requestId, availableDecisions] of [
    ["approval-decisions-object", { accept: true }],
    ["approval-decisions-scalar", "accept"],
  ] as const) {
    const events = mapCodexAppServerMessage(
      commandApproval(requestId, { itemId: "command-malformed-decisions", availableDecisions }),
      CONTEXT,
    ).events.map(({ event }) => event);
    const opened = events.find((event) => event.type === "request.opened");
    assert.deepEqual(opened?.type === "request.opened" && opened.payload.request.requestKind === "approval"
      ? opened.payload.request.options.map((option) => option.optionId) : null, ["accept", "cancel"]);
    assert.deepEqual(events.flatMap((event) => event.type === "runtime.warning" ? [event.payload.code] : []), ["codex_approval_decisions_unread"]);
  }
  // Codex's own decisions are offered as listed, even without a one-time acceptance or a plain denial.
  for (const decisions of [["acceptForSession", "decline"], ["accept", "cancel"]]) {
    const opened = mapCodexAppServerMessage(commandApproval(`approval-${decisions.join("-")}`, { itemId: "command-2", availableDecisions: decisions }), CONTEXT)
      .events.find(({ event }) => event.type === "request.opened")?.event;
    assert.deepEqual(opened?.type === "request.opened" && opened.payload.request.requestKind === "approval"
      ? opened.payload.request.options.map((option) => option.optionId) : null, decisions);
  }
  assert.throws(() => mapCodexAppServerMessage(
    { id: "approval-without-turn", method: "item/commandExecution/requestApproval", params: { threadId: "thread-1" } },
    CONTEXT,
  ), /missing its provider turn id/);
  assert.throws(() => mapCodexAppServerMessage(
    { id: "input-without-questions", method: "item/tool/requestUserInput", params: { threadId: "thread-1", turnId: "turn-1", itemId: "tool-1" } },
    CONTEXT,
  ), /missing its questions/);

  const mapped = mapCodexAppServerMessage({
    method: "turn/completed",
    params: { threadId: "thread-1", turn: { id: "turn-1", status: "failed", error: { message: "Provider failed" } } },
  }, CONTEXT);
  assert.equal(mapped.terminal, "failed");
  assert.deepEqual(mapped.events.map(({ event }) => event.type), ["turn.completed"]);
  assert.equal(mapped.events[0]?.event.type === "turn.completed" ? mapped.events[0].event.payload.outcome : null, "failed");
});
