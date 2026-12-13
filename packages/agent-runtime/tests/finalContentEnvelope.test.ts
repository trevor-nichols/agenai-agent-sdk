import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  AGENT_PROTOCOL_VERSION,
  AgentProtocolValidationError,
} from "@agen-ai/agent-protocol";

import { validateAgentProviderOutput } from "../src/outputs.js";

const part = (chunkIndex: number, text = "final capture") => ({ streamKind: "command_output", chunkIndex, text });
const output = (finalContent: readonly unknown[], type = "item.completed") => ({
  kind: "event",
  event: {
    protocolVersion: AGENT_PROTOCOL_VERSION, type, sessionId: "session:final", turnId: "turn:final",
    occurredAt: "2026-11-21T00:00:00.000Z",
    payload: { itemId: "item:final", itemKind: "command_execution", status: "completed", finalContent },
  },
});

test("provider output validation checks final content placement, ordering and both size limits", () => {
  const valid = output([part(0)]);
  assert.deepEqual(validateAgentProviderOutput(valid), valid);
  const tooLarge = Array.from({ length: Math.floor(1_048_576 / 4_000) + 1 },
    (_, index) => part(index, "x".repeat(4_000)));
  for (const invalid of [
    output([part(0)], "item.started"),
    output([part(0)], "item.updated"),
    output([part(1), part(0)]),
    output([part(0, "x".repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH + 1))]),
    output(tooLarge),
  ]) assert.throws(() => validateAgentProviderOutput(invalid), AgentProtocolValidationError);
});
