// ------------------------------------------------------------------------------------------------
//                fake-session.mjs - Packed agent-host example over the runtime fake provider - Dependencies: none
// ------------------------------------------------------------------------------------------------

export const AGENT_HOST_FAKE_PACKAGES = Object.freeze([
  "@agen-ai/validation",
  "@agen-ai/agent-protocol",
  "@agen-ai/agent-runtime",
  "@agen-ai/agent-host",
]);

/** The export rewrites only the entrypoint's examples root, so the directory is built from it. */
export const agentHostFakeExample = (publicExamplesRoot) => Object.freeze({
  name: "agent-host-fake",
  directory: `${publicExamplesRoot}/agent-host`,
  entry: "fake-session.ts",
});

const exact = (value) => ({ kind: "exact", value });

/** Hand-written; the turn events are the fake provider's own order. */
export const EXPECTED_AGENT_HOST_FAKE_REPORT = Object.freeze({
  example: "agent-host-fake",
  authentication: {
    apiKey: { status: "authenticated", method: "api_key", turn: "completed" },
    harnessLogin: {
      before: { status: "unauthenticated", openSession: "refused" },
      phases: ["idle", "starting", "waiting", "verifying", "succeeded"],
      interaction: { kind: "device_code", verificationUrl: "https://fake.example/device", userCode: "FAKE-0001" },
      after: { status: "authenticated", method: "harness_login", accountLabel: "fake-user@example.com" },
      turn: "completed",
    },
    canceledFlow: { phase: "canceled", accountUnchanged: true },
  },
  turn: {
    events: ["turn.started", "item.started", "content.delta", "usage.observed", "request.opened",
      "turn.state_changed:waiting_for_request", "turn.state_changed:running", "turn.completed"],
    outcome: "completed",
  },
  request: { options: ["approval:allow-once", "approval:deny-once"], answer: "approval:allow-once" },
  unansweredRequest: { disposition: "canceled", outcome: "completed" },
  resume: { fromStore: true, outcome: "completed" },
  idleResume: { parked: true, resumed: true, outcome: "completed" },
  usage: { viewId: "fake-turn-usage", inputTokens: exact(24), outputTokens: exact(8) },
});
