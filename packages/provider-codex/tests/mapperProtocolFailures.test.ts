// ------------------------------------------------------------------------------------------------
//                mapperProtocolFailures.test.ts - Codex native failures, retries and terminal evidence - Dependencies: mapper
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentSessionId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import {
  mapCodexAppServerMessage,
  type CodexRuntimeMappingContext,
} from "../src/node/mapper.js";
import type { CodexJsonObject, CodexJsonValue } from "../src/node/protocol.js";

const CONTEXT: CodexRuntimeMappingContext = {
  sessionId: parseAgentSessionId("codex-mapper-session"),
  turnId: parseAgentTurnId("codex-mapper-turn"),
  providerThreadId: "thread-1",
  occurredAt: "2026-07-14T12:00:00.000Z",
  workingDirectory: "/workspace",
};

test("Codex typed native failures preserve category and recovery without terminalizing notifications", () => {
  const cases = [
    ["contextWindowExceeded", "context_limit", { kind: "user_action", action: "change_configuration" }],
    ["sessionBudgetExceeded", "budget_exhausted", { kind: "user_action", action: "change_configuration" }],
    ["usageLimitExceeded", "quota_exhausted", { kind: "user_action", action: "review_allowance" }],
    // Codex 0.172.0's spend limits, policy and inference hook refusals.
    ["apiKeySpendLimitExceeded", "budget_exhausted", { kind: "user_action", action: "review_allowance" }],
    ["projectSpendLimitExceeded", "budget_exhausted", { kind: "user_action", action: "review_allowance" }],
    ["organizationSpendLimitExceeded", "budget_exhausted", { kind: "user_action", action: "review_allowance" }],
    ["bioPolicy", "permission", { kind: "none" }],
    ["inferenceHookDenied", "permission", { kind: "none" }],
    ["rateLimitExceeded", "rate_limited", { kind: "retry" }],
    ["serverOverloaded", "overloaded", { kind: "retry" }],
    ["unauthorized", "authentication", { kind: "user_action", action: "authenticate" }],
    ["badRequest", "invalid_request", { kind: "user_action", action: "change_configuration" }],
    ["cyberPolicy", "permission", { kind: "none" }],
    ["misalignmentPolicyViolation", "permission", { kind: "none" }],
    ["internalServerError", "provider", { kind: "unknown" }],
    ["threadRollbackFailed", "provider", { kind: "unknown" }],
    ["sandboxError", "provider", { kind: "unknown" }],
    ["other", "unknown", { kind: "unknown" }],
    [null, "unknown", { kind: "unknown" }],
    ["unrecognizedFutureFailure", "unknown", { kind: "unknown" }],
    [{ futureFailure: { opaqueNativeDetail: "not-public" } }, "unknown", { kind: "unknown" }],
    [{ activeTurnNotSteerable: { turnKind: "review" } }, "invalid_request", { kind: "none" }],
    [{ activeTurnNotSteerable: { turnKind: "compact" } }, "invalid_request", { kind: "none" }],
  ] as const;
  for (const [codexErrorInfo, category, recovery] of cases) {
    const mapped = mapCodexAppServerMessage({
      method: "error",
      params: {
        threadId: "thread-1", turnId: "turn-1", willRetry: false,
        error: { message: "Native failure", codexErrorInfo, additionalDetails: null },
      },
    }, CONTEXT);
    const event = mapped.events[0]?.event;
    assert.equal(mapped.terminal, undefined);
    assert.equal(event?.type, "runtime.error");
    assert.equal(event?.type === "runtime.error" ? event.payload.error.category : null, category, JSON.stringify(codexErrorInfo));
    assert.deepEqual(event?.type === "runtime.error" ? event.payload.error.recovery : null, recovery, JSON.stringify(codexErrorInfo));
  }
});

test("Codex tagged transport failures use narrow HTTP evidence and preserve exhausted retry uncertainty", () => {
  for (const tag of ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"] as const) {
    for (const [status, category, recovery] of [
      [null, tag === "responseTooManyFailedAttempts" ? "provider" : "transport", { kind: tag === "responseTooManyFailedAttempts" ? "unknown" : "retry" }],
      [503, tag === "responseTooManyFailedAttempts" ? "provider" : "transport", { kind: tag === "responseTooManyFailedAttempts" ? "unknown" : "retry" }],
      [65_535, tag === "responseTooManyFailedAttempts" ? "provider" : "transport", { kind: tag === "responseTooManyFailedAttempts" ? "unknown" : "retry" }],
      [401, "authentication", { kind: "user_action", action: "authenticate" }],
      [403, "permission", { kind: "user_action", action: "review_access" }],
      [429, "rate_limited", { kind: "retry" }],
    ] as const) {
      const mapped = mapCodexAppServerMessage({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "failed", error: { message: "Native failure", codexErrorInfo: { [tag]: { httpStatusCode: status } } } },
        },
      }, CONTEXT);
      const event = mapped.events[0]?.event;
      assert.equal(mapped.terminal, "failed");
      assert.ok(event?.type === "turn.completed" && event.payload.outcome === "failed");
      assert.ok(event.payload.error);
      assert.equal(event.payload.error.category, category, `${tag}/${status}`);
      assert.deepEqual(event.payload.error.recovery, recovery, `${tag}/${status}`);
      assert.deepEqual(event.payload.error.context, status === null ? undefined : { status: String(status) });
    }
  }
});

test("Codex classifications a newer Codex shapes differently classify without stopping the turn", () => {
  const unknown = { category: "unknown", code: "codex_app_server_error", message: "Codex app-server reported an error.", recovery: { kind: "unknown" } };
  const transport = { category: "transport", code: "codex_http_connection_failed", message: "failure", recovery: { kind: "retry" } };
  const cases: readonly (readonly [CodexJsonValue, object])[] = [
    [{}, unknown],
    [["rateLimitExceeded"], unknown],
    [{ futureFailure: null }, unknown],
    [{ httpConnectionFailed: { httpStatusCode: null }, responseStreamDisconnected: { httpStatusCode: null } }, unknown],
    [{ httpConnectionFailed: { httpStatusCode: "429" } }, transport],
    [{ httpConnectionFailed: { httpStatusCode: 65_536 } }, transport],
    [{ httpConnectionFailed: {} }, transport],
    ["httpConnectionFailed", transport],
    [{ httpConnectionFailed: { httpStatusCode: 429, retryAfterSeconds: 3 } },
      { category: "rate_limited", code: "codex_http_connection_failed", message: "failure", recovery: { kind: "retry" }, context: { status: "429" } }],
    [{ activeTurnNotSteerable: { turnKind: "futureTurnKind" } },
      { category: "invalid_request", code: "codex_active_turn_not_steerable", message: "failure", recovery: { kind: "none" } }],
    [{ unauthorized: { realm: "added by a newer Codex" } },
      { category: "authentication", code: "codex_unauthorized", message: "failure", recovery: { kind: "user_action", action: "authenticate" } }],
  ];
  for (const [codexErrorInfo, error] of cases) {
    const mapped = mapCodexAppServerMessage({
      method: "error",
      params: {
        threadId: "thread-1", turnId: "turn-1", willRetry: false,
        error: { message: "failure", codexErrorInfo, additionalDetails: { futureDetail: true }, misalignment: "future" },
      },
    }, CONTEXT);
    assert.deepEqual(mapped.events.map(({ event }) => event.type === "runtime.error" ? event.payload.error : event.type), [error],
      JSON.stringify(codexErrorInfo));
  }
});

test("Codex retry notifications with fields a newer Codex adds report the same retry", () => {
  const params = { threadId: "thread-1", turnId: "turn-1", willRetry: true,
    error: { message: "Busy", codexErrorInfo: "serverOverloaded", additionalDetails: null } };
  const retry = (native: CodexJsonObject) => mapCodexAppServerMessage({ method: "error", params: native }, CONTEXT).events
    .map(({ event }) => event.type === "runtime.retrying" ? event.payload : event.type);
  const expected = [{ owner: "provider", error: { category: "overloaded", code: "codex_server_overloaded", message: "Busy", recovery: { kind: "retry" } } }];
  assert.deepEqual(retry(params), expected);
  assert.deepEqual(retry({ ...params, attempt: 2 }), expected);
  assert.deepEqual(retry({ ...params, error: { ...params.error, retryAfterMs: 500 } }), expected);
});

test("Codex malformed failure envelopes fail closed and a completion with failure evidence is failed", () => {
  const malformedErrors: readonly CodexJsonValue[] = [[], "failure", { message: 1 }, { codexErrorInfo: "unauthorized" }];
  for (const error of malformedErrors) {
    assert.throws(() => mapCodexAppServerMessage({
      method: "error",
      params: { threadId: "thread-1", turnId: "turn-1", willRetry: false, error },
    }, CONTEXT), /shape drift/u);
  }
  const malformedNotifications: readonly CodexJsonObject[] = [
    { threadId: "thread-1", turnId: "turn-1", error: { message: "failure" } },
    { threadId: "thread-1", turnId: "turn-1", willRetry: "true", error: { message: "failure" } },
    { threadId: "thread-1", willRetry: true, error: { message: "failure" } },
  ];
  for (const params of malformedNotifications) {
    assert.throws(() => mapCodexAppServerMessage({ method: "error", params }, CONTEXT), /correlation or shape drift/u);
  }
  const conflicting = mapCodexAppServerMessage({
    method: "turn/completed",
    params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed", error: { message: "failure", codexErrorInfo: "unauthorized" } } },
  }, CONTEXT);
  assert.equal(conflicting.terminal, "failed");
  const failed = conflicting.events.at(-1)?.event;
  assert.equal(failed?.type === "turn.completed" && failed.payload.outcome === "failed" && failed.payload.error.message, "failure");
  assert.deepEqual(mapCodexAppServerMessage({
    method: "turn/completed", params: { threadId: "subagent-thread", turn: { id: "turn-1", status: "failed" } },
  }, CONTEXT), { events: [] });
  assert.throws(() => mapCodexAppServerMessage({
    method: "turn/completed", params: { threadId: "thread-1", turn: { id: "different-turn", status: "failed" } },
  }, CONTEXT, { providerTurnId: "turn-1" }), /correlation drift/u);
});

test("Codex provider retries report an observation without invented counters", () => {
  const mapped = mapCodexAppServerMessage({
    method: "error",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      willRetry: true,
      error: { message: "Busy", codexErrorInfo: "serverOverloaded", additionalDetails: null },
    },
  }, CONTEXT);
  assert.equal(mapped.terminal, undefined);
  const event = mapped.events[0]?.event;
  assert.equal(event?.type, "runtime.retrying");
  assert.deepEqual(event?.type === "runtime.retrying" ? event.payload : null, {
    owner: "provider",
    error: {
      category: "overloaded",
      code: "codex_server_overloaded",
      message: "Busy",
      recovery: { kind: "retry" },
    },
  });
});
