// ------------------------------------------------------------------------------------------------
//                mapperProtocolDeltas.test.ts - Codex streaming deltas stay chunked and bounded - Dependencies: mapper, displayText
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENT_PROTOCOL_JSON_BYTES_LIMIT,
  agentProtocolSerializedJsonBytes,
  parseAgentSessionId,
  parseAgentTurnId,
} from "@agen-ai/agent-protocol";
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT } from "@agen-ai/agent-runtime";

import { withCodexDisplay } from "../src/node/displayText.js";
import { mapCodexAppServerMessage, type CodexRuntimeMappingContext } from "../src/node/mapper.js";
import { codexContentDeltas } from "../src/node/mapperPayloads.js";
import { CodexItemMappingError } from "../src/node/mapperItems.js";
import { REDACTING_DISPLAY, WITH_REDACTING_POLICY, WITHOUT_DISPLAY_POLICY } from "./support/codexMapping.js";

const CONTEXT: CodexRuntimeMappingContext = {
  sessionId: parseAgentSessionId("codex-mapper-session"),
  turnId: parseAgentTurnId("codex-mapper-turn"),
  providerThreadId: "thread-1",
  occurredAt: "2026-07-14T12:00:00.000Z",
  workingDirectory: "/workspace",
};

test("a Codex piece without the item it belongs to is refused, never placed on an invented item", () => {
  for (const method of ["item/agentMessage/delta", "item/reasoning/textDelta", "item/commandExecution/outputDelta"]) {
    assert.throws(
      () => mapCodexAppServerMessage({ method, params: { threadId: "thread-1", turnId: "turn-1", delta: "text" } }, CONTEXT),
      (error: unknown) => error instanceof CodexItemMappingError && error.reasonCode === "codex_delta_item_id_missing",
    );
  }
  assert.equal(mapCodexAppServerMessage({
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "message-1", delta: "text" },
  }, CONTEXT).events.length, 1);
});

test("Codex oversized Unicode deltas are chunked and remain inside the complete host envelope", () => {
  const mapped = mapCodexAppServerMessage({
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "message-1", delta: "🙂".repeat(5_000) },
  }, CONTEXT);

  assert.deepEqual(
    mapped.events.map(({ event }) => event.type === "content.delta" ? Array.from(event.payload.delta).length : 0),
    [2_000, 2_000, 1_000],
  );
  for (const { event, evidence } of mapped.events) {
    assert.ok(agentProtocolSerializedJsonBytes(event) < AGENT_PROTOCOL_JSON_BYTES_LIMIT);
    assert.ok(evidence);
    assert.ok(evidence.dataBytes <= AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT);
  }
});

test("Codex delta chunking preserves valid pairs and always advances across lone surrogates", async (t) => {
  const boundaryValue = `${"x".repeat(3_999)}🙂tail`;
  assert.deepEqual(codexContentDeltas(boundaryValue), ["x".repeat(3_999), "🙂tail"]);
  assert.deepEqual(codexContentDeltas("\uD800"), ["\uD800"]);
  const benign = "Use a token bucket and keep credentials out of logs.";
  const credentials = ["OPENAI_API_KEY=sk-1234567890abcdef", "vendor-cli --api-key supersecretvalue"];

  await t.test(WITHOUT_DISPLAY_POLICY, () => {
    assert.deepEqual(codexContentDeltas(benign), [benign]);
    assert.deepEqual(credentials.map((value) => codexContentDeltas(value)), credentials.map((value) => [value]));
  });
  await t.test(WITH_REDACTING_POLICY, () => {
    const [shownBenign, ...shownCredentials] = withCodexDisplay(REDACTING_DISPLAY,
      () => [benign, ...credentials].map((value) => codexContentDeltas(value)));
    assert.deepEqual(shownBenign, [benign]);
    assert.deepEqual(shownCredentials.map((chunks) => chunks.length), [1, 1]);
    assert.ok(shownCredentials.every(([chunk]) => chunk !== undefined && chunk.length > 0));
    assert.doesNotMatch(JSON.stringify(shownCredentials), /sk-1234567890abcdef|supersecretvalue/u);
  });
});
