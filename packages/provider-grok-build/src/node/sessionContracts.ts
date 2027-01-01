// ------------------------------------------------------------------------------------------------
//                sessionContracts.ts - Grok Build session materialization contracts
// ------------------------------------------------------------------------------------------------

import type { AgentProviderSessionContext } from "@agen-ai/agent-runtime";

import type { ProviderSessionIdentity } from "@agen-ai/provider-kit";
import type { SessionMaterializationLifecycleState } from "@agen-ai/provider-kit";
import type { GrokBuildSessionObservations } from "./mapperTypes.js";
import type { GrokBuildMaterializedSession } from "./sessionMaterializer.js";
import type { GrokBuildTurnRoute } from "./turnRouter.js";
import type { GrokBuildEffortOmission } from './effortOmissions.js';
import type { GrokBuildSettingsSelection } from './sessionSettings.js';

// ------------------------------------------------------------------------------------------------
//                Runtime Contracts
// ------------------------------------------------------------------------------------------------

export type GrokBuildSessionRuntimeState =
  SessionMaterializationLifecycleState;

export interface GrokBuildSessionRuntimeAccess {
  readonly control?: GrokBuildMaterializedSession['control'];
  readonly providerThreadId: string;
  readonly materializationRevision: number;
  readonly resumed: boolean;
  readonly attestation: GrokBuildMaterializedSession["attestation"];
  readonly workspaceRoot: string;
  readonly contextUsage: GrokBuildMaterializedSession["contextUsage"];
  readonly tokenUsage?: GrokBuildMaterializedSession["tokenUsage"];
  readonly environment: GrokBuildMaterializedSession['environment'];
  readonly observations: GrokBuildSessionObservations;
  readonly sessionState: GrokBuildMaterializedSession['sessionState'];
  readonly modeObservation: GrokBuildMaterializedSession['modeObservation'];
  readonly setMode: GrokBuildMaterializedSession['setMode'];
}

export interface GrokBuildSessionTurnLease
  extends GrokBuildSessionRuntimeAccess {
  readonly client: GrokBuildMaterializedSession["client"];
  readonly prompt: GrokBuildMaterializedSession["prompt"];
  readonly readBranchPosition?: GrokBuildMaterializedSession['readBranchPosition'];
  readonly drainOnExit: GrokBuildMaterializedSession["drainOnExit"];
  readonly reportFailure: GrokBuildMaterializedSession['reportFailure'];
  readonly takeUnrestoredSettings: GrokBuildMaterializedSession['takeUnrestoredSettings'];
  readonly takeIgnoredResponses: GrokBuildMaterializedSession['takeIgnoredResponses'];
  readonly routeFailure: (observer: (error: Error) => void) => void;
  readonly cancelActiveOperations: () => Promise<void>;
  readonly waitForUser: () => void;
  readonly resume: () => void;
  readonly complete: () => Promise<void>;
}

export interface GrokBuildSessionTurnReservation
  extends GrokBuildSessionTurnLease {
  readonly activate: (route: GrokBuildTurnRoute) => Promise<void>;
}

export interface GrokBuildSessionMaterializationRuntime {
  readonly current: () => GrokBuildSessionRuntimeAccess | null;
  readonly context: ProviderSessionIdentity;
  readonly ensureStarted: (
    input: AgentProviderSessionContext,
    providerThreadId: string | null,
    onProviderThreadCreated?: (providerThreadId: string) => void,
  ) => Promise<GrokBuildSessionRuntimeAccess>;
  readonly beginTurn: (
    input: AgentProviderSessionContext,
    providerThreadId: string | null,
    route: GrokBuildTurnRoute,
  ) => Promise<GrokBuildSessionTurnLease>;
  readonly prepareTurn: (
    input: AgentProviderSessionContext,
    providerThreadId: string | null,
    expectedEnvironment?: GrokBuildMaterializedSession['environment'],
  ) => Promise<GrokBuildSessionTurnReservation>;
  /** Settles the member's current selections on Grok: on the running session, or a new process for a permission mode. */
  readonly applySettings: (input: AgentProviderSessionContext, providerThreadId: string, onProviderExecutionStarted: () => void,
    selection: GrokBuildSettingsSelection) => Promise<void>;
  readonly pendingEffortOmissions: () => GrokBuildEffortOmission[];
  readonly stop: () => Promise<void>;
  readonly dispose: () => Promise<void>;
  readonly inspect: () => Readonly<{
    state: GrokBuildSessionRuntimeState;
    providerThreadId: string | null;
    activeTurn: boolean;
    waitingForUser: boolean;
    activeReverseRequestsOrInference: boolean;
  }>;
}
