// ------------------------------------------------------------------------------------------------
//                sessions.ts - Provider adapter and session SPI - Dependencies: agent protocol
// ------------------------------------------------------------------------------------------------

import type {
  AgentAuthenticationFlow,
  AgentCollaborationControlInput,
  AgentCollaborationNode,
  AgentCollaborationSpawnInput,
  AgentConfigurationCatalog,
  AgentConfigurationSelectionInput,
  AgentError,
  AgentGeneratedResourceDescriptor,
  AgentGeneratedResourceId,
  AgentManagedContentCatalog,
  AgentOperationCatalog,
  AgentOperationInvocation,
  AgentOperationResult,
  AgentRequestResolution,
  AgentSessionBinding,
  AgentSessionBranchSource,
  AgentSessionConfiguration,
  AgentSessionId,
  AgentStructuredOutputRequest,
  AgentTurnId,
  AgentTurnInputContent,
  AgentTurnInteractionMode,
  AgentTurnInputPart,
  AgentTurnInterruptionReason,
} from "@agen-ai/agent-protocol";

import type { AgentProviderAuthenticationListMethodsInput, AgentProviderAuthenticationMethod } from "./authentication/methods.js";
import type { AgentAuthenticationInput } from "./authentication/types.js";
import type { AgentNativeContinuationContext, AgentNativeContinuationSupport } from "./nativeContinuations/types.js";
import type { AgentCleanupOutcome } from "./cleanupOutcome.js";
import type { MaybePromise } from "./foundation.js";
import type { AgentSessionHostBinding, AgentSessionHostBindingSupport } from "./hostBindings/types.js";
import type { AgentProviderOutput } from "./outputs.js";
import type { AgentArtifactCandidate } from "./artifacts.js";
import type { AgentProviderSessionInteractionContext, AgentSessionInteractionContext, AgentSessionInteractionSupport } from "./sessionInteractions/types.js";
import type {
  AgentEnvironmentObservationPort,
} from "./environment/types.js";
import type { AgentExecutionInput, AgentExecutionInputSupport } from "./executionInput/types.js";
import type { AgentApprovalPolicy, AgentApprovalPolicySupport, AgentSessionApprovalPolicy } from "./approvalPolicy/types.js";

// ------------------------------------------------------------------------------------------------
//                Session Open Contracts
// ------------------------------------------------------------------------------------------------

export interface AgentProviderSessionContext {
  readonly sessionId: AgentSessionId;
  readonly workingDirectory: string;
  readonly configuration: AgentSessionConfiguration;
  readonly approvalPolicy?: AgentApprovalPolicy;
  readonly signal?: AbortSignal;
  readonly hostBinding?: AgentSessionHostBinding;
  readonly interactions?: AgentProviderSessionInteractionContext;
}

/** Reports a new binding. Providers may observe a returned thenable and contain its rejection. */
export type AgentSessionBindingCreatedObserver = (
  binding: AgentSessionBinding,
) => unknown;

export interface AgentProviderCreateSessionInput
  extends AgentProviderSessionContext {
  readonly onBindingCreated: AgentSessionBindingCreatedObserver;
  readonly output?: AgentStructuredOutputRequest;
}

export interface AgentProviderResumeSessionInput
  extends AgentProviderSessionContext {
  readonly binding: AgentSessionBinding;
}

export interface AgentProviderBranchSessionInput
  extends AgentProviderSessionContext {
  readonly source: AgentSessionBranchSource;
  readonly onBindingCreated: AgentSessionBindingCreatedObserver;
}

// ------------------------------------------------------------------------------------------------
//                Session Operation Contracts
// ------------------------------------------------------------------------------------------------

export type AgentProviderExecutionStartedObserver = () => void;

export type AgentProviderOutputObserver = (
  output: AgentProviderOutput,
) => MaybePromise<void>;

export interface AgentProviderStartTurnInput {
  readonly turnId: AgentTurnId;
  readonly interactionMode: AgentTurnInteractionMode;
  readonly parts: readonly AgentTurnInputPart[];
  readonly summary?: string;
  readonly deadlineAt?: string;
  readonly output?: AgentStructuredOutputRequest;
  readonly signal?: AbortSignal;
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
}

export interface AgentProviderResolveRequestInput {
  readonly resolution: AgentRequestResolution;
  readonly signal?: AbortSignal;
  /**
   * The application's own wait when a validating adapter also supplies an execution-lifetime signal.
   * Null means the application supplied no caller signal. When absent, `signal` also represents the caller's wait.
   */
  readonly callerSignal?: AbortSignal | null;
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
}

/** Acceptance of the canonical answer or step, not model consumption or turn completion. */
export type AgentRequestResolutionResult =
  | Readonly<{ status: "delivered" }>
  | Readonly<{ status: "rejected"; requestState: "pending" | "unavailable"; error: AgentError }>
  | Readonly<{ status: "delivery_uncertain"; error: AgentError }>;

export interface AgentProviderTurnExecution {
  readonly turnId: AgentTurnId;
  readonly outputs: AsyncIterable<AgentProviderOutput>;
  readonly input?: AgentExecutionInput;
  readonly resolveRequest: (input: AgentProviderResolveRequestInput) => Promise<AgentRequestResolutionResult>;
}

export interface AgentProviderInterruptTurnInput {
  readonly turnId: AgentTurnId;
  readonly reason: AgentTurnInterruptionReason;
  readonly requestedAt?: string;
  readonly signal?: AbortSignal;
  /**
   * Called by the validated session in the tick it hands the interruption to the provider, never earlier, and stripped
   * before the provider sees the input: a call that rejects without it reached no native interruption.
   */
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
}

export interface AgentProviderListInput {
  readonly signal?: AbortSignal;
}

export interface AgentProviderApplyConfigurationSelectionInput {
  readonly selection: AgentConfigurationSelectionInput;
  readonly signal?: AbortSignal;
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
}

export interface AgentProviderInvokeOperationInput {
  readonly invocation: AgentOperationInvocation;
  readonly observationTurnId: AgentTurnId;
  /** A caller can abort its own output wait. Session close can also end the operation with its AbortError reason. */
  readonly signal?: AbortSignal;
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
  /**
   * A validating runtime with a callback failure reporter reports each failure and continues delivering output. It also
   * delivers the provider's output for this operation after the operation settled or its caller left, until the session
   * stops; then it completes each item this callback saw start and not end as `canceled`.
   */
  readonly onOutput?: AgentProviderOutputObserver;
}

export interface AgentProviderSpawnCollaborationInput {
  readonly spawn: AgentCollaborationSpawnInput;
  readonly signal?: AbortSignal;
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
}

export interface AgentProviderControlCollaborationInput {
  readonly control: AgentCollaborationControlInput;
  readonly signal?: AbortSignal;
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
}

export interface AgentProviderGetGeneratedResourceInput {
  readonly resourceId: AgentGeneratedResourceId;
  readonly signal?: AbortSignal;
}

export interface AgentGeneratedResourceInspection {
  readonly descriptor: AgentGeneratedResourceDescriptor;
  readonly candidate?: AgentArtifactCandidate;
}

export interface AgentProviderSteerTurnInput extends AgentTurnInputContent {
  readonly turnId: AgentTurnId;
  readonly signal?: AbortSignal;
  /**
   * Called by the validated session in the tick it hands the steering input to the provider, never earlier, and stripped
   * before the provider sees the input: a call that rejects without it reached no native steering.
   */
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
}

export type AgentProviderSessionCloseReason =
  | "idle"
  | "shutdown"
  | "replaced"
  | "contract_rejected"
  | "error"
  | "other";

export interface AgentProviderCloseSessionInput {
  readonly reason?: AgentProviderSessionCloseReason;
  /**
   * Bounds this caller's wait for receipts, never the cleanup: entered native cleanup remains owned after the wait ends,
   * and the callers that remain keep waiting for its actual outcome. When it aborts, a registry caller rejects at once
   * with its abort reason, and a raw driver may instead return `cleanup_owed`; neither claims completion. A registry
   * caller whose signal had already aborted rejects at once as well: it joins a close under way without changing it, and
   * rejects the same way when none is under way or one has completed. Through the registry, the provider receives one
   * shared signal that aborts when the last waiting caller leaves, on every run, the runtime's own automatic close
   * included: that close waits through its first run until an explicit caller that joined it leaves.
   */
  readonly signal?: AbortSignal;
}

export type AgentProviderOperationStatus =
  | "accepted"
  | "completed"
  | "failed"
  | "canceled"
  | "waiting_for_request";

export interface AgentProviderOperationResult {
  readonly status: AgentProviderOperationStatus;
  readonly outputs?: readonly AgentProviderOutput[];
  readonly error?: AgentError;
}

export interface AgentProviderTurnInterruptionResult {
  readonly status: AgentProviderOperationStatus;
  readonly error?: AgentError;
  readonly outputs?: never;
}

export type AgentTurnSteeringResult =
  | Readonly<{ status: "delivered" }>
  | Readonly<{ status: "accepted"; error?: never }>
  | Readonly<{ status: "rejected"; error: AgentError }>
  | Readonly<{ status: "delivery_uncertain"; error: AgentError }>;

// ------------------------------------------------------------------------------------------------
//                Capability-Matched Operation Ports
// ------------------------------------------------------------------------------------------------

export type AgentTurnInterruption =
  | Readonly<{ kind: "unsupported" }>
  | Readonly<{
      kind: "supported";
      interruptTurn: (
        input: AgentProviderInterruptTurnInput,
      ) => MaybePromise<AgentProviderTurnInterruptionResult>;
    }>;

export type AgentTurnSteering =
  | Readonly<{ kind: "unsupported" }>
  | Readonly<{
      kind: "supported";
      steerTurn: (
        input: AgentProviderSteerTurnInput,
      ) => MaybePromise<AgentTurnSteeringResult>;
    }>;

export type AgentSessionConfigurationControl =
  | Readonly<{ kind: "managed" }>
  | Readonly<{
      kind: "selectable";
      listConfiguration: (
        input?: AgentProviderListInput,
      ) => MaybePromise<AgentConfigurationCatalog>;
      applyConfigurationSelection: (
        input: AgentProviderApplyConfigurationSelectionInput,
      ) => MaybePromise<AgentProviderOperationResult>;
    }>;

export type AgentOperationControl =
  | Readonly<{ kind: "unsupported" }>
  | Readonly<{
      kind: "supported";
      listOperations: (
        input?: AgentProviderListInput,
      ) => MaybePromise<AgentOperationCatalog>;
      /**
       * Output refused by session close ends this operation with the session's AbortError reason, and so does a provider
       * that rejects with that reason, which its signal aborted with, or with an error carrying it.
       */
      invokeOperation: (
        input: AgentProviderInvokeOperationInput,
      ) => MaybePromise<AgentOperationResult>;
    }>;

export type AgentManagedContentInventory =
  | Readonly<{ kind: "unsupported" }>
  | Readonly<{
      kind: "supported";
      listManagedContent: (
        input?: AgentProviderListInput,
      ) => MaybePromise<AgentManagedContentCatalog>;
    }>;

export type AgentCollaborationControl =
  | Readonly<{ kind: "unsupported" }>
  | Readonly<{
      kind: "supported";
      spawnCollaboration: (
        input: AgentProviderSpawnCollaborationInput,
      ) => MaybePromise<AgentCollaborationNode>;
      controlCollaboration: (
        input: AgentProviderControlCollaborationInput,
      ) => MaybePromise<AgentCollaborationNode>;
    }>;

export type AgentGeneratedResourceAccess =
  | Readonly<{ kind: "unsupported" }>
  | Readonly<{
      kind: "supported";
      getGeneratedResource: (
        input: AgentProviderGetGeneratedResourceInput,
      ) => MaybePromise<AgentGeneratedResourceInspection>;
    }>;

export interface AgentProviderSession {
  readonly binding: AgentSessionBinding;
  readonly approvalPolicy?: AgentSessionApprovalPolicy;
  readonly startTurn: (
    input: AgentProviderStartTurnInput,
  ) => AgentProviderTurnExecution;
  readonly interruption: AgentTurnInterruption;
  readonly steering: AgentTurnSteering;
  readonly configuration: AgentSessionConfigurationControl;
  readonly operations: AgentOperationControl;
  readonly managedContent: AgentManagedContentInventory;
  readonly environment: AgentEnvironmentObservationPort;
  readonly collaboration: AgentCollaborationControl;
  readonly generatedResources: AgentGeneratedResourceAccess;
  /** Completes within the cleanup deadline. A later close can retry any returned cleanup debt. */
  readonly close: (input: AgentProviderCloseSessionInput) => MaybePromise<AgentCleanupOutcome | void>;
}

// ------------------------------------------------------------------------------------------------
//                Adapter and Authentication Contracts
// ------------------------------------------------------------------------------------------------

export type AgentSessionResumption =
  | Readonly<{ kind: "unsupported" }>
  | Readonly<{
      kind: "supported";
      resumeSession: (
        input: AgentProviderResumeSessionInput,
      ) => MaybePromise<AgentProviderSession>;
    }>;

export type AgentSessionBranching =
  | Readonly<{ kind: "unsupported" }>
  | Readonly<{
      kind: "through_turn";
      branchSession: (
        input: AgentProviderBranchSessionInput,
      ) => MaybePromise<AgentProviderSession>;
    }>;

export interface AgentProviderAuthenticationStartInput {
  readonly attemptId: string;
  readonly flow: AgentAuthenticationFlow;
  /** One of the methods `listMethods` returned, for a provider that lists them. */
  readonly methodId?: string;
  readonly deadlineAt?: string;
  readonly signal?: AbortSignal;
}

export interface AgentProviderAuthenticationCancelInput {
  readonly attemptId: string;
  readonly providerLoginId?: string;
  readonly reason?: "user_requested" | "timeout" | "shutdown" | "other";
  readonly signal?: AbortSignal;
}

export interface AgentProviderAuthenticationRespondInput {
  readonly attemptId: string;
  readonly input: AgentAuthenticationInput;
  readonly signal?: AbortSignal;
  /**
   * Called by the validated authentication port in the tick it hands the input to the provider, never earlier, and
   * stripped before the provider sees the input: a call that rejects without it reached no native login.
   */
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
}

export interface AgentProviderAuthenticationSignOutInput {
  readonly signal?: AbortSignal;
}

export type AgentProviderAuthentication =
  | Readonly<{ kind: "unsupported" }>
  | Readonly<{
      kind: "supported";
      /**
       * A validating runtime releases the reader at once on `return()` or `throw()`. A terminal progress it pulled for a
       * read the release overtook reached no application, so it reports that terminal once, without content, on the
       * `agen-ai:agent-runtime:authentication-reader` diagnostics channel.
       */
      start: (
        input: AgentProviderAuthenticationStartInput,
      ) => AsyncIterable<AgentProviderOutput>;
      cancel: (
        input: AgentProviderAuthenticationCancelInput,
      ) => MaybePromise<AgentProviderOperationResult>;
      /** Sends the user's typed input to a terminal login the attempt is still running. */
      respond?: (
        input: AgentProviderAuthenticationRespondInput,
      ) => MaybePromise<AgentProviderOperationResult>;
      /** The harness's own sign-out; the harness removes what its login stored. */
      signOut?: (
        input?: AgentProviderAuthenticationSignOutInput,
      ) => MaybePromise<AgentProviderOperationResult>;
      /** The harness's own logins to choose from, when it offers several per flow. */
      listMethods?: (
        input?: AgentProviderAuthenticationListMethodsInput,
      ) => MaybePromise<readonly AgentProviderAuthenticationMethod[]>;
    }>;

export interface AgentProviderAdapter {
  readonly approvalPolicy?: AgentApprovalPolicySupport;
  readonly executionInput?: AgentExecutionInputSupport;
  readonly sessionInteractions?: AgentSessionInteractionSupport;
  readonly hostBinding?: AgentSessionHostBindingSupport;
  readonly nativeContinuations?: AgentNativeContinuationSupport;
  readonly createSession: (
    input: AgentProviderCreateSessionInput,
  ) => MaybePromise<AgentProviderSession>;
  readonly resumption: AgentSessionResumption;
  readonly branching: AgentSessionBranching;
  readonly authentication: AgentProviderAuthentication;
}

export type AgentSessionOpenContext = Omit<AgentProviderSessionContext, "interactions"> & Readonly<{
  interactions?: AgentSessionInteractionContext; nativeContinuations?: AgentNativeContinuationContext;
}>;
export type AgentCreateSessionInput = AgentSessionOpenContext & Readonly<{
  onBindingCreated: AgentSessionBindingCreatedObserver;
  output?: AgentStructuredOutputRequest;
}>;
export type AgentResumeSessionInput = AgentSessionOpenContext & Readonly<{ binding: AgentSessionBinding }>;
export type AgentBranchSessionInput = AgentSessionOpenContext & Readonly<{ source: AgentSessionBranchSource; onBindingCreated: AgentSessionBindingCreatedObserver }>;
export type AgentValidatedProviderAdapter = Omit<AgentProviderAdapter, "createSession" | "resumption" | "branching"> & Readonly<{
  createSession: (input: AgentCreateSessionInput) => MaybePromise<AgentProviderSession>;
  resumption: Readonly<{ kind: "unsupported" }> | Readonly<{ kind: "supported"; resumeSession: (input: AgentResumeSessionInput) => MaybePromise<AgentProviderSession> }>;
  branching: Readonly<{ kind: "unsupported" }> | Readonly<{ kind: "through_turn"; branchSession: (input: AgentBranchSessionInput) => MaybePromise<AgentProviderSession> }>;
}>;
