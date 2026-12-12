// ------------------------------------------------------------------------------------------------
//                usage.ts - Per-session token usage ledger - Dependencies: protocol, runtime usage
// ------------------------------------------------------------------------------------------------

import type {
  AgentCapabilities,
  AgentSessionId,
  AgentUsageObservedEvent,
} from "@agen-ai/agent-protocol";
import {
  admitTokenUsageEvent,
  createTokenUsageLedger,
  summarizeTokenUsageView,
  type AgentTokenUsageViewSummary,
} from "@agen-ai/agent-runtime/usage";

export interface AgentHostUsageLedger {
  readonly observe: (event: AgentUsageObservedEvent) => void;
  readonly summary: () => AgentTokenUsageViewSummary | null;
}

/** Summarizes the one view the provider declares authoritative; observations of other views still admit. */
export function createAgentHostUsageLedger(
  capabilities: AgentCapabilities,
  sessionId: AgentSessionId,
): AgentHostUsageLedger {
  const authoritative = capabilities.tokenUsage.kind === "supported"
    ? capabilities.tokenUsage.views.find(({ view }) => view.authority === "authoritative")?.view.viewId
    : undefined;
  let ledger = createTokenUsageLedger({ sessionId });
  return Object.freeze({
    observe(event: AgentUsageObservedEvent) {
      const admission = admitTokenUsageEvent(ledger, event);
      if (admission.status !== "rejected") ledger = admission.ledger;
    },
    summary: () => authoritative === undefined ? null : summarizeTokenUsageView(ledger, authoritative) ?? null,
  });
}
