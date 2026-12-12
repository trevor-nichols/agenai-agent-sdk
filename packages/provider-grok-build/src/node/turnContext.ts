// ------------------------------------------------------------------------------------------------
//                turnContext.ts - Retained live Grok prompt ownership across request pauses
// ------------------------------------------------------------------------------------------------

import type { AcpJsonValue } from "@agen-ai/acp-transport";
import type { AgentError, AgentSessionId, AgentTurnId } from '@agen-ai/agent-protocol';
import type {
  AgentProviderTurnInterruptionResult,
} from "@agen-ai/agent-runtime";

import type { BoundedAsyncQueue } from "@agen-ai/provider-kit";
import type {
  GrokBuildTurnMappingContext,
  GrokBuildTurnMappingState,
} from "./mapperTypes.js";
import type { GrokBuildSessionTurnLease } from "./sessionContracts.js";
import type { GrokBuildTurnQueueEvent } from "./turnEvents.js";
import type { GrokBuildNativeRequest } from './nativeRequests.js';
import type { GrokBuildModeObservation } from './acpBoundary.js';
import { GrokBuildTurnExecutionError } from './turnErrors.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export type GrokBuildRetainedTurnStatus =
  | "initializing"
  | "active"
  | "waiting_for_request"
  | "resuming"
  | "canceling"
  | "terminal";

export type GrokBuildPromptSettlement =
  | Readonly<{ kind: "completed"; response: AcpJsonValue }>
  | Readonly<{ kind: "rejected"; failure: AgentError }>
  | Readonly<{ kind: "failed"; error: Error }>;

export interface GrokBuildRetainedTurnContext {
  readonly mappingContext: GrokBuildTurnMappingContext;
  readonly mappingState: GrokBuildTurnMappingState;
  readonly runtimeAccess: GrokBuildSessionTurnLease;
  readonly queue: BoundedAsyncQueue<GrokBuildTurnQueueEvent>;
  readonly promptSettlement: Promise<GrokBuildPromptSettlement>;
  readonly cancelController: AbortController;
  /** Requests routed to this prompt until their reply writes settle. Null closes admission. */
  nativeRequests: Set<GrokBuildNativeRequest> | null;
  planMode?: Readonly<{
    observed: GrokBuildModeObservation;
    /** Absent for a mode we found. Null means we changed mode without observing its previous value. */
    restoreTo?: string | null;
  }>;
  promptSubmitted: boolean;
  branchBefore?: Awaited<ReturnType<NonNullable<GrokBuildSessionTurnLease['readBranchPosition']>>>;
  promptResponseObserved?: boolean;
  status: GrokBuildRetainedTurnStatus;
  cancellationAttempt?: Promise<AgentProviderTurnInterruptionResult>;
}

export function closeGrokBuildTurnRequests(retained: GrokBuildRetainedTurnContext): void {
  const requests = retained.nativeRequests;
  retained.nativeRequests = null;
  for (const request of requests ?? []) request.withdraw();
}

export async function enterGrokBuildTurnPlanMode(retained: GrokBuildRetainedTurnContext, signal?: AbortSignal): Promise<void> {
  const lease = retained.runtimeAccess;
  const before = lease.modeObservation();
  if (before.mode === 'plan') retained.planMode = { observed: before };
  else retained.planMode = { observed: await lease.setMode('plan', before, signal), restoreTo: before.mode ?? null };
}

export function assertGrokBuildTurnMode(retained: GrokBuildRetainedTurnContext): void {
  if (retained.planMode && retained.runtimeAccess.modeObservation() !== retained.planMode.observed) {
    throw new GrokBuildTurnExecutionError('grok_build_mode_superseded');
  }
}

/** Returns false when the original mode was unobserved and reuse would retain our temporary mode. */
export async function restoreGrokBuildTurnMode(retained: GrokBuildRetainedTurnContext): Promise<boolean> {
  const { planMode, runtimeAccess } = retained;
  if (planMode?.restoreTo === undefined || runtimeAccess.modeObservation() !== planMode.observed) return true;
  if (planMode.restoreTo === null) return false;
  await runtimeAccess.setMode(planMode.restoreTo, planMode.observed);
  return true;
}

export class GrokBuildRetainedTurnError extends Error {
  constructor(readonly reasonCode: string) {
    super("The retained Grok Build turn did not match the host command.");
    this.name = "GrokBuildRetainedTurnError";
  }
}

// ------------------------------------------------------------------------------------------------
//                Exact Scope Assertion
// ------------------------------------------------------------------------------------------------

export function assertGrokBuildRetainedTurnContext(input: {
  readonly retained: GrokBuildRetainedTurnContext;
  readonly sessionId: AgentSessionId;
  readonly turnId: AgentTurnId;
}): void {
  const context = input.retained.mappingContext;
  if (
    context.sessionId !== input.sessionId ||
    context.turnId !== input.turnId
  ) {
    throw new GrokBuildRetainedTurnError(
      "grok_build_retained_turn_scope_mismatch",
    );
  }
}
