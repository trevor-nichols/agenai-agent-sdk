// ------------------------------------------------------------------------------------------------
//                types.ts - Standalone agent host public contracts - Dependencies: protocol, runtime
// ------------------------------------------------------------------------------------------------

import type {
  AgentAuthenticationFlow,
  AgentConfigurationCatalog,
  AgentConfigurationValue,
  AgentError,
  AgentEvent,
  AgentRequest,
  AgentRequestResolution,
  AgentSessionBinding,
  AgentSessionConfiguration,
  AgentStructuredOutputRequest,
  AgentTurnInputPart,
  AgentTurnInteractionMode,
  AgentTurnOutcome,
} from "@agen-ai/agent-protocol";
import type {
  AgentAuthenticationInput,
  AgentAuthenticationInteraction,
  AgentAuthenticationState,
  AgentProviderAuthenticationMethod,
  AgentProviderDriver,
  AgentProviderInstanceDefinition,
  AgentProviderOutput,
  AgentTokenUsageViewSummary,
} from "@agen-ai/agent-runtime";

// ------------------------------------------------------------------------------------------------
//                Host Construction
// ------------------------------------------------------------------------------------------------

export interface AgentHostLimits {
  readonly maxLiveSessions?: number;
  readonly maxLiveSessionsPerInstance?: number;
  /** A session without a turn for this long closes its provider session and resumes on its next turn. */
  readonly idleTtlMs?: number;
  /** An unanswered request receives the harness's own cancel after this long. */
  readonly requestTimeoutMs?: number;
  /**
   * An interruption the harness has not confirmed closes the session natively after this long; the default is
   * `requestTimeoutMs` when that is set, and 30,000 ms otherwise.
   */
  readonly interruptTimeoutMs?: number;
  /** A login flow is canceled natively after this long; the default is 300,000 ms. */
  readonly authenticationTimeoutMs?: number;
}

export interface CreateAgentHostInput {
  readonly drivers: readonly AgentProviderDriver[];
  readonly instances: readonly AgentProviderInstanceDefinition[];
  readonly store?: AgentSessionStore;
  readonly limits?: AgentHostLimits;
}

export interface AgentHostOpenSessionInput {
  readonly instanceId: string;
  readonly cwd: string;
  readonly sessionId?: string;
  /** A string chooses a single-select option id; harness defaults fill every other field. */
  readonly configuration?: Readonly<Record<string, string | AgentConfigurationValue>>;
  /** Bind a native session-scoped schema at creation. The binding cannot be resumed, branched or steered. */
  readonly output?: AgentStructuredOutputRequest;
}

/** Hosts created by this package expose native login discovery. Existing structural hosts remain valid. */
export interface AgentHostWithAuthenticationMethods extends AgentHost {
  /** No discovery port returns undefined. A supported but empty catalog returns an empty array. */
  listAuthenticationMethods(instanceId: string, signal?: AbortSignal): Promise<readonly AgentProviderAuthenticationMethod[] | undefined>;
}

export interface AgentHost {
  openSession(input: AgentHostOpenSessionInput): Promise<AgentHostSession>;
  resumeSession(sessionId: string): Promise<AgentHostSession>;
  listConfiguration(instanceId: string, signal?: AbortSignal): Promise<AgentConfigurationCatalog>;
  getAuthentication(instanceId: string, signal?: AbortSignal): Promise<AgentHostAuthenticationState>;
  startAuthentication(instanceId: string, input: Readonly<{ flow: AgentAuthenticationFlow; methodId?: string }>): Promise<AgentHostAuthenticationState>;
  respondToAuthentication(
    instanceId: string,
    input: Readonly<{ flowId: string; input: AgentAuthenticationInput }>,
  ): Promise<AgentHostAuthenticationState>;
  cancelAuthentication(instanceId: string, flowId: string): Promise<AgentHostAuthenticationState>;
  signOut(instanceId: string): Promise<AgentHostAuthenticationState>;
  watchAuthentication(instanceId: string, signal?: AbortSignal): AsyncIterable<AgentHostAuthenticationState>;
  dispose(): Promise<void>;
}

// ------------------------------------------------------------------------------------------------
//                Authentication
// ------------------------------------------------------------------------------------------------

export type AgentHostAuthenticationPhase =
  | "idle"
  | "starting"
  | "waiting"
  | "verifying"
  | "succeeded"
  | "failed"
  | "canceled"
  | "expired";

export interface AgentHostAuthenticationState {
  readonly instanceId: string;
  readonly providerKey: string;
  /** `unknown` when the provider cannot tell; the harness keeps every credential itself. */
  readonly account: AgentAuthenticationState;
  readonly flows: readonly AgentAuthenticationFlow[];
  readonly phase: AgentHostAuthenticationPhase;
  readonly flowId: string | null;
  readonly interaction: AgentAuthenticationInteraction | null;
  readonly expiresAt: string | null;
  /** Short host-written text, never harness output. */
  readonly message: string | null;
  readonly error?: AgentError;
}

// ------------------------------------------------------------------------------------------------
//                Sessions and Turns
// ------------------------------------------------------------------------------------------------

export type AgentHostTurnInput =
  | string
  | Readonly<{
      parts: readonly AgentTurnInputPart[];
      interactionMode?: AgentTurnInteractionMode;
      output?: AgentStructuredOutputRequest;
    }>;

export interface AgentHostTurnHandlers {
  onEvent?(event: AgentEvent): void | Promise<void>;
  /** Every provider output, including lifecycle, evidence and artifacts. */
  onOutput?(output: AgentProviderOutput): void | Promise<void>;
  /** `null` sends the harness's own cancel; the signal aborts when the request is no longer answerable. */
  onRequest?(request: AgentRequest, signal: AbortSignal): Promise<AgentRequestResolution | null>;
}

export interface AgentHostTurnResult {
  readonly turnId: string;
  readonly outcome: AgentTurnOutcome;
  readonly reason?: string;
  readonly structuredOutput: unknown;
}

/** An accepted steering dispatch still waits for native evidence that the running turn recorded the input. */
export type AgentHostSteeringResult =
  | Readonly<{ status: "delivered" }>
  | Readonly<{ status: "accepted" }>
  | Readonly<{ status: "rejected" | "delivery_uncertain"; error: AgentError }>;

export interface AgentHostBranchInput {
  readonly throughTurnId: string;
  readonly sessionId?: string;
}

export interface AgentHostSession {
  readonly sessionId: string;
  run(input: AgentHostTurnInput, handlers?: AgentHostTurnHandlers): Promise<AgentHostTurnResult>;
  stream(input: AgentHostTurnInput, handlers?: Omit<AgentHostTurnHandlers, "onEvent">): AsyncIterable<AgentEvent>;
  interrupt(): Promise<void>;
  readonly steer?: (input: AgentHostTurnInput) => Promise<AgentHostSteeringResult>;
  readonly branch?: (input: AgentHostBranchInput) => Promise<AgentHostSession>;
  /** The authoritative view the provider declares, or `null` when it declares none or reported nothing. */
  usage(): AgentTokenUsageViewSummary | null;
  close(): Promise<void>;
}

// ------------------------------------------------------------------------------------------------
//                Session Store
// ------------------------------------------------------------------------------------------------

/** JSON-serializable; the provider binding is opaque and must be stored exactly. */
export interface AgentHostSessionRecord {
  readonly sessionId: string;
  readonly instanceId: string;
  readonly providerKey: string;
  readonly workingDirectory: string;
  readonly configuration: AgentSessionConfiguration;
  readonly binding: AgentSessionBinding;
  /** Session-scoped output cannot be restored. Persist this marker, never the request or result. */
  readonly resumable?: false;
  /** The acquisition that holds this record: every host write and delete is conditional on it. */
  readonly owner: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * The host always passes the owner condition. A durable store applies it atomically and rejects with
 * `AgentSessionStoreConflictError`, changing nothing, when the condition fails. The host reads a record back after
 * each acquisition, but no lease holds it between that read and the native resume: one live host per store is the
 * supported deployment.
 */
export interface AgentSessionStore {
  /**
   * Writes `record` while the stored record's `owner` is `expectedOwner`, or while none is stored when it is `null`:
   * `INSERT ... ON CONFLICT (id) DO NOTHING` or `UPDATE ... WHERE id = ? AND owner = ?`, rejecting when no row changed,
   * whether the row is gone or another owner holds it.
   */
  save(record: AgentHostSessionRecord, expectedOwner: string | null): Promise<void>;
  load(sessionId: string): Promise<AgentHostSessionRecord | null>;
  /**
   * Deletes the record while `owner` holds it (`DELETE ... WHERE id = ? AND owner = ?`). When no row was deleted, an
   * absent row is already deleted and resolves; a row another owner holds rejects.
   */
  delete(sessionId: string, owner: string): Promise<void>;
}
