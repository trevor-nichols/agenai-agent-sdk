// ------------------------------------------------------------------------------------------------
//                collaborationConformance.ts - Declared collaboration control conformance - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type {
  AgentCapabilities,
  AgentCollaborationControlInput,
  AgentCollaborationNode,
  AgentCollaborationSpawnInput,
  AgentTurnInputContent,
} from "@agen-ai/agent-protocol";

import type { AgentProviderOutput } from "../outputs.js";
import type { AgentProviderSession } from "../sessions.js";
import { requireCheck } from "./conformanceError.js";

// ------------------------------------------------------------------------------------------------
//                Declared Controls
// ------------------------------------------------------------------------------------------------

type AgentCollaborationPort = Extract<
  AgentProviderSession["collaboration"],
  { readonly kind: "supported" }
>;

const CHECK = "collaboration";
const TERMINAL_STATUSES: ReadonlySet<AgentCollaborationNode["status"]> = new Set([
  "completed",
  "failed",
  "canceled",
]);
const DEFAULT_STEER_INPUT: AgentTurnInputContent = {
  parts: [{ type: "text", text: "Additional collaboration conformance input." }],
};

async function controlOnce(
  port: AgentCollaborationPort,
  control: AgentCollaborationControlInput,
): Promise<AgentCollaborationNode> {
  let executionStarted = 0;
  const node = await port.controlCollaboration({
    control,
    onProviderExecutionStarted: () => {
      executionStarted += 1;
    },
  });
  requireCheck(
    node.collaborationId === control.collaborationId && executionStarted === 1,
    CHECK,
    `Collaboration ${control.action} did not return its node with one execution-start receipt.`,
  );
  return node;
}

/**
 * Spawns the fixture node when `spawn` is declared and applies each other declared host control to
 * it. Returns the number of nodes it exercised; a harness that spawns its own nodes exercises none here.
 */
export async function checkHostCollaborationControls(input: {
  readonly capability: AgentCapabilities["collaboration"];
  readonly session: AgentProviderSession;
  readonly spawn: AgentCollaborationSpawnInput | undefined;
  readonly steeringInput: AgentTurnInputContent | undefined;
}): Promise<number> {
  const { capability, session } = input;
  if (capability.kind === "unsupported") {
    requireCheck(session.collaboration.kind === "unsupported", CHECK,
      "Unsupported collaboration exposed callable ports.");
    return 0;
  }
  requireCheck(session.collaboration.kind === "supported", CHECK,
    "Supported collaboration has no matching ports.");
  const declared = new Set(capability.controlActions);
  if (!declared.has("spawn")) return 0;
  requireCheck(input.spawn !== undefined, CHECK, "Declared collaboration spawn requires a spawn fixture.");
  const port = session.collaboration;
  let spawnStarted = 0;
  let node = await port.spawnCollaboration({
    spawn: input.spawn,
    onProviderExecutionStarted: () => {
      spawnStarted += 1;
    },
  });
  requireCheck(spawnStarted === 1, CHECK, "Collaboration spawn did not report one execution start.");
  const { collaborationId } = node;
  if (declared.has("inspect")) await controlOnce(port, { action: "inspect", collaborationId });
  if (declared.has("steer")) {
    node = await controlOnce(port, { action: "steer", collaborationId, ...(input.steeringInput ?? DEFAULT_STEER_INPUT) });
  }
  if (declared.has("stop")) {
    node = await controlOnce(port, { action: "stop", collaborationId, reason: "user_requested" });
    requireCheck(node.status === "canceled" && node.outcome?.kind === "canceled", CHECK,
      "Collaboration stop did not cancel the node.");
  }
  if (declared.has("close")) {
    requireCheck(TERMINAL_STATUSES.has(node.status), CHECK,
      "Declared collaboration close needs a terminal node: declare stop or use a spawn fixture that finishes.");
    const closed = await controlOnce(port, { action: "close", collaborationId });
    let replayStarted = 0;
    const replayed = await port.controlCollaboration({
      control: { action: "close", collaborationId },
      onProviderExecutionStarted: () => {
        replayStarted += 1;
      },
    });
    requireCheck(closed.closedAt !== undefined && replayed === closed && replayStarted === 0, CHECK,
      "Collaboration close was not idempotent.");
  }
  return 1;
}

// ------------------------------------------------------------------------------------------------
//                Harness-Reported Nodes
// ------------------------------------------------------------------------------------------------

/** Requires at least one exercised node and inspects every node the main turn reported when `inspect` is declared. */
export async function checkReportedCollaborationNodes(input: {
  readonly capability: AgentCapabilities["collaboration"];
  readonly session: AgentProviderSession;
  readonly outputs: readonly AgentProviderOutput[];
  readonly hostExercisedNodes: number;
}): Promise<void> {
  if (input.capability.kind === "unsupported" || input.session.collaboration.kind !== "supported") return;
  const reported = new Set<AgentCollaborationNode["collaborationId"]>();
  for (const output of input.outputs) {
    if (output.kind === "event" && output.event.type === "collaboration.updated") {
      reported.add(output.event.payload.node.collaborationId);
    }
  }
  requireCheck(input.hostExercisedNodes + reported.size > 0, CHECK,
    "Supported collaboration requires a spawn fixture or a main turn that reports a collaboration node.");
  if (!input.capability.controlActions.includes("inspect")) return;
  for (const collaborationId of reported) {
    await controlOnce(input.session.collaboration, { action: "inspect", collaborationId });
  }
}
