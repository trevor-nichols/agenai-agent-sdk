// ------------------------------------------------------------------------------------------------
//                mapperProtocol.test.ts - Neutral mapping over official Codex notification shapes - Dependencies: mapper
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENT_PROTOCOL_JSON_BYTES_LIMIT,
  AGENT_PROTOCOL_VERSION,
  parseAgentEvent,
  parseAgentSessionId,
  parseAgentTurnId,
} from "@agen-ai/agent-protocol";
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT } from "@agen-ai/agent-runtime";
import type { ProviderMappedProviderObservation } from "@agen-ai/provider-kit";

import {
  mapCodexAppServerMessage,
  type CodexRuntimeMappingContext,
} from "../src/node/mapper.js";
import type { CodexAppServerInboundMessage, CodexJsonObject } from "../src/node/protocol.js";
import { runtimeEventsFixture } from "./support/codexMapping.js";

const CONTEXT: CodexRuntimeMappingContext = {
  sessionId: parseAgentSessionId("codex-mapper-session"),
  turnId: parseAgentTurnId("codex-mapper-turn"),
  providerThreadId: "thread-1",
  occurredAt: "2026-07-14T12:00:00.000Z",
  workingDirectory: "/workspace",
};

function mapEvents(messages: readonly CodexAppServerInboundMessage[]) {
  return messages.flatMap((message) => mapCodexAppServerMessage(message, CONTEXT).events);
}

function eventOfType(events: readonly ProviderMappedProviderObservation[], eventType: string) {
  return events.find((event) => event.event.type === eventType);
}

test('Codex account, rate-limit, moderation and read-state notifications are dropped whatever a newer Codex puts in them', () => {
  const hints = { providerTurnId: 'native-turn' };
  const notifications: readonly (readonly [string, CodexJsonObject])[] = [
    ['account/updated', { authMode: 'chatgpt', planType: 'pro' }],
    ['account/updated', { authMode: 'future-mode', planType: 'x'.repeat(81), futureField: { added: true } }],
    ['account/rateLimits/updated', { rateLimits: { primary: null } }],
    ['account/rateLimits/updated', { futureField: 'added by a newer Codex' }],
    ['turn/moderationMetadata', { threadId: CONTEXT.providerThreadId, turnId: 'native-turn', metadata: { structured_output: { title: 'Never a final candidate' } } }],
    ['turn/moderationMetadata', { threadId: CONTEXT.providerThreadId, turnId: 'native-turn', metadata: 'x'.repeat(AGENT_PROTOCOL_JSON_BYTES_LIMIT) }],
    ['thread/readState/changed', { threadId: CONTEXT.providerThreadId, readState: { revision: 'opaque-revision', firstUnread: { type: 'turn', turnId: 'previous-turn' } } }],
    ['thread/readState/changed', { threadId: CONTEXT.providerThreadId, readState: { revision: 'r'.repeat(161), firstUnread: { type: 'futurePosition' } } }],
  ];
  for (const [method, params] of notifications) {
    assert.deepEqual(mapCodexAppServerMessage({ method, params }, CONTEXT, hints), { events: [] }, `${method} ${JSON.stringify(params).slice(0, 80)}`);
  }
});

test("Codex official-shape fixture maps every supported family to strict neutral events", () => {
  // Thread token totals belong to the materialization's usage series, not the stateless mapper.
  const events = mapEvents(runtimeEventsFixture().notifications.filter((message) =>
    !("method" in message && message.method === "thread/tokenUsage/updated")));

  assert.deepEqual(events.map(({ event }) => event.type), [
    "runtime.warning",
    "turn.started",
    "item.started",
    "content.delta",
    "content.delta",
    "content.delta",
    "content.delta",
    "content.delta",
    "item.updated",
    "content.delta",
    "turn.plan.updated",
    "turn.diff.updated",
    "progress.updated",
    "progress.updated",
    "runtime.warning",
    "runtime.warning",
    "turn.completed",
  ]);
  for (const { event, evidence } of events) {
    assert.equal(event.protocolVersion, AGENT_PROTOCOL_VERSION);
    assert.deepEqual(parseAgentEvent(event), event);
    assert.ok(evidence);
    assert.ok(evidence.dataBytes <= AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT);
  }
  const configurationWarning = events[0];
  assert.deepEqual(configurationWarning?.event.type === "runtime.warning" ? configurationWarning.event.payload : null, {
    code: "codex_configuration_warning",
    message: "Project config disabled at /workspace/private/.codex",
    context: { operation: "configWarning", component: "codex_app_server" },
  });

  const userItem = events.find(({ event }) => event.type === "item.started");
  assert.equal(userItem?.event.type === "item.started" ? userItem.event.payload.itemKind : null, "user_message");
  const rawReasoning = events.filter(({ event }) =>
    event.type === "content.delta" && event.payload.streamKind === "reasoning_text");
  assert.equal(rawReasoning[0]?.evidence?.category, "provider_event");
  const patch = events.find(({ event, evidence }) => event.type === "content.delta" && evidence?.source === "item/fileChange/patchUpdated")?.event;
  assert.equal(patch?.type === "content.delta" && patch.payload.delta, "@@ -1 +1 @@\n-secret\n+replacement");
  const diff = eventOfType(events, "turn.diff.updated");
  assert.deepEqual(diff?.event.payload, {
    summary: "Codex updated 1 file.",
    fileCount: 1,
    byteSize: 81,
    additions: 1,
    deletions: 1,
  });
  assert.equal(JSON.stringify(diff).includes("secret-token"), false);
  const reroute = events.at(-2);
  assert.deepEqual(reroute?.event.type === "runtime.warning" ? reroute.event.payload : null, {
    code: "codex_model_rerouted",
    message: "model rerouted: requested -> fallback",
    context: { operation: "model/rerouted", component: "codex_app_server", status: "availability" },
  });
  assert.equal(JSON.stringify(reroute).includes("secret-token"), false);

  const progressEvents = events.filter(({ event }) => event.type === "progress.updated");
  const firstProgress = progressEvents[0]?.event.type === "progress.updated" ? progressEvents[0].event.payload : null;
  assert.equal(firstProgress?.title, "quality");
  assert.equal(firstProgress?.message, "Checking quality");
});

test("Codex mapper tolerates release methods it does not know and maps unknown items as unknown", () => {
  assert.deepEqual(mapCodexAppServerMessage({
    method: "future/notification",
    params: { threadId: "thread-1" },
  }, CONTEXT), { events: [] });
  const future = mapCodexAppServerMessage({
    method: "item/started",
    params: { threadId: "thread-1", turnId: "turn-1", item: { id: "future-1", type: "futureItem" } },
  }, CONTEXT).events[0]?.event;
  assert.equal(future?.type, "item.started");
  assert.equal(future?.type === "item.started" ? future.payload.itemKind : null, "unknown");
});

test("Codex thread settings and subagent-thread notifications are native state, not drift", () => {
  const settings: readonly CodexJsonObject[] = [
    { threadId: "thread-1", threadSettings: { approvalPolicy: "never", modelProvider: "azure", sandboxPolicy: { type: "dangerFullAccess" }, futureSetting: true } },
    { threadId: "subagent-thread", threadSettings: {} },
  ];
  for (const params of settings) {
    assert.deepEqual(mapCodexAppServerMessage({ method: "thread/settings/updated", params }, CONTEXT), { events: [] });
  }
  assert.deepEqual(mapCodexAppServerMessage({
    method: "thread/readState/changed",
    params: { threadId: "subagent-thread", readState: { revision: "1" } },
  }, CONTEXT), { events: [] });
  assert.deepEqual(mapCodexAppServerMessage({
    method: "remoteControl/status/changed",
    params: { status: "enabled" },
  }, CONTEXT), { events: [] });
});

test("Codex status-less item variants derive status from their lifecycle notification", () => {
  const map = (method: string, item: CodexJsonObject) =>
    mapCodexAppServerMessage({ method, params: { threadId: "thread-1", turnId: "turn-1", item } }, CONTEXT).events[0]?.event;
  const started = map("item/started", { id: "message-1", type: "agentMessage", text: "Working" });
  const completed = map("item/completed", { id: "message-1", type: "agentMessage", text: "Done" });
  const failed = map("item/completed", { id: "command-1", type: "commandExecution", status: "failed" });

  assert.equal(started?.type === "item.started" ? started.payload.status : null, "in_progress");
  assert.equal(completed?.type === "item.completed" ? completed.payload.status : null, "completed");
  assert.equal(failed?.type === "item.completed" ? failed.payload.status : null, "failed");
});

test("Codex hook notifications preserve distinct run identities", () => {
  const events = mapEvents([
    { method: "hook/started", params: { threadId: "thread-1", turnId: "turn-1", run: { id: "hook-1", eventName: "quality", status: "running" } } },
    { method: "hook/started", params: { threadId: "thread-1", turnId: "turn-1", run: { id: "hook-2", eventName: "format", status: "running" } } },
  ]);

  assert.deepEqual(events.map(({ event }) => event.type === "progress.updated" ? event.payload.title : null), ["quality", "format"]);
  assert.equal(
    events[0]?.event.type === "progress.updated" &&
      events[1]?.event.type === "progress.updated" &&
      events[0].event.payload.progressId !== events[1].event.payload.progressId,
    true,
  );
});
