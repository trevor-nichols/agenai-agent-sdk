import type { AgentInstanceId, AgentManagedContentCatalog, AgentSessionConfiguration, AgentTurnInteractionMode, AgentRequestResolution, AgentStructuredOutputResult } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderTurnInterruptionResult, AgentRequestResolutionResult, AgentProviderSessionContext, AgentTurnSteeringResult } from '@agen-ai/agent-runtime';

import type { SessionMaterializeInput } from '@agen-ai/provider-kit';
import type { ProviderInterruptTurnContext, ProviderResolveRequestContext, ProviderRunTurnContext, ProviderSteerTurnContext } from '@agen-ai/provider-kit';
import type { CodexAppServerClient, CodexReplyDelivery } from '../client.js';
import type { CodexProcessFailureObserver } from '../diagnostics.js';
import type { CodexEffectiveSettings } from '../effectiveSettings.js';
import type { CodexEnvironmentObservation } from '../environment/observation.js';
import type { CodexCallWaiters } from '../client/joinedCall.js';
import type { CodexMappedMessage, CodexPendingRequest, CodexRuntimeMappingContext, CodexSessionObservations } from '../mapperTypes.js';
import type { CodexAppServerInboundMessage } from '../protocol.js';
import type { CodexThreadUsageOrigin, CodexTokenUsage } from '../usage.js';
import type { CodexRestoreReceipt } from '../session/settingsRestore.js';
import type { CodexItemPublication } from './publicationQueue.js';

export interface CodexNativeSessionResources {
  readonly client: CodexAppServerClient;
  readonly context: AgentProviderSessionContext;
  readonly instanceId: AgentInstanceId;
  readonly threadId: string;
  readonly usageOrigin: CodexThreadUsageOrigin;
  readonly environment: CodexEnvironmentObservation;
  readonly observations: CodexSessionObservations;
}

export interface CodexTurnDependencies {
  /** Live app-server sessions accept `outputSchema` and report thread token usage. */
  readonly structuredOutput: boolean;
  readonly instanceId: AgentInstanceId;
  readonly now: () => Date;
  /** Bounds a request Codex must answer before a turn's end or a session's close. */
  readonly requestTimeoutMs: number;
}

export interface CodexTurnCoordinator {
  readonly previousTurnEnd: CodexNativeTurnState['previousTurnEnd'];
  readonly runTurn: (input: ProviderRunTurnContext, preparationSignal: AbortSignal, waiters: CodexCallWaiters<'turn'>, onAdmitted: () => void) => AsyncIterable<AgentProviderOutput>;
  readonly resolveRequest: (input: ProviderResolveRequestContext) => Promise<AgentRequestResolutionResult>;
  readonly interruptTurn: (
    input: ProviderInterruptTurnContext,
    invalidateMaterialization: () => Promise<void>,
    cancelPreparation: () => void,
  ) => Promise<AgentProviderTurnInterruptionResult>;
  readonly steerTurn: (input: ProviderSteerTurnContext) => Promise<AgentTurnSteeringResult>;
  readonly retire: () => void;
  /**
   * Before a close's restore, a running turn gets Codex's interrupt and its end, so it never runs a step with a
   * restored value; whether no turn still runs, within the close's deadline `signal`. Never throws.
   */
  readonly endRunningTurn: (signal: AbortSignal) => Promise<boolean>;
  /**
   * Returns the thread's settings to where the session found them, within the close's deadline `signal`; never throws.
   * Resolves to the restore's receipt, which the caller asks once the client's seal has drained Codex's accepted
   * output, since a receipt the paused reader left there is Codex's answer too; one still owed settles later.
   */
  readonly restoreSettings: (signal: AbortSignal) => Promise<CodexRestoreReceipt>;
}

export interface CodexSessionMaterialization extends CodexNativeSessionResources {
  readonly turns: CodexTurnCoordinator;
  readonly usage: CodexTokenUsage;
}

export interface CreateCodexProviderSessionInput {
  readonly context: AgentProviderSessionContext;
  /** The installed Codex's latest settings and models, which decide the session's offered options. */
  readonly effectiveSettings: () => CodexEffectiveSettings | undefined;
  readonly providerConversationId: string | null;
  readonly onProviderConversationCreated?: (providerConversationId: string) => void;
  readonly materialize: (
    input: SessionMaterializeInput,
    configuration: AgentSessionConfiguration,
  ) => Promise<CodexSessionMaterialization>;
  readonly closeClient: (client: CodexAppServerClient) => Promise<void>;
  /** A process's stop as far as its observed exit, for a reopen: the rest of the stop goes on, owned. */
  readonly stopProcess: (client: CodexAppServerClient) => Promise<void>;
  /** Every process the session still owns, driven to its full stop; `retry`, a failed one stopped again (the close's). */
  readonly joinSessionStops: (sessionId: string, retry?: boolean) => Promise<void>;
  /** The session's close under way: the instance's disposal joins it, and admits the processes it opens to reach Codex again. */
  readonly joinClose?: (sessionId: string, finished: Promise<void>) => void;
  readonly observations: CodexSessionObservations;
  /** The application's prompt recipes; absent, managed content is unsupported. */
  readonly managedContent?: AgentManagedContentCatalog;
  readonly now: () => Date;
  /** `onDiagnostic` for what the session's close reports, once per session. */
  readonly onFailure?: CodexProcessFailureObserver;
  /** The close's one budget, from its start: taking over an opening, ending a turn, every receipt wait and the restore. */
  readonly requestTimeoutMs: number;
}

export type CodexResponseDelivery = CodexReplyDelivery;

export interface CodexTurnRequests {
  /** Every item the turn publishes, held open until it reaches a terminal. */
  readonly publication: CodexItemPublication;
  readonly resetItemTracking: () => void;
  readonly mapMessageForTurn: (
    message: CodexAppServerInboundMessage,
    providerTurnId: string,
    context: () => CodexRuntimeMappingContext,
    structuredOutput?: AgentStructuredOutputResult,
  ) => CodexMappedMessage;
  /** The execution leaves native turn `providerTurnId` before its `turn/started`: Codex's receipt starts it, and what waited follows. */
  readonly startFromReceipt: (
    started: CodexMappedMessage,
    providerTurnId: string,
    context: () => CodexRuntimeMappingContext,
  ) => CodexMappedMessage;
  /**
   * Withdraws the requests still open in native turn `providerTurnId` when the execution leaves it without
   * Codex's terminal. It writes no reply: after Codex exits nothing can, and while Codex runs on, ingress
   * writes Codex's own cancel when that turn ends.
   */
  readonly withdrawOpenRequests: (providerTurnId: string, context: () => CodexRuntimeMappingContext) => CodexMappedMessage['events'];
  readonly findPendingRequest: (requestId: string) => CodexPendingRequest | undefined;
  /**
   * Writes Codex's reply. `delivered`: the write completed while the request was still open; `unavailable`:
   * Codex had already retired it, so nothing was written; `retired`: Codex resolved or withdrew it, or its
   * turn or the session ended, before the write completed; `failed`: the write failed.
   */
  readonly deliverResponse: (pending: CodexPendingRequest, resolution: AgentRequestResolution, waiters: CodexCallWaiters<'reply'>) => Promise<CodexResponseDelivery>;
}

export interface CodexNativeTurnState {
  /** The native turn Codex runs for this session, until its `turn/completed` arrives. */
  readonly activeTurnId: string | null;
  readonly inFlightTurnStart: Promise<string | null> | null;
  /** The running execution's own `turn/start`; null before it is written, after Codex refused it, and between executions. */
  readonly executionTurnStart: Promise<string | null> | null;
  readonly activeInteractionMode: AgentTurnInteractionMode | null;
  readonly beginExecution: (interactionMode: AgentTurnInteractionMode) => void;
  /** Owns a `turn/start` until its receipt settles, so teardown can wait for the turn it names. */
  readonly trackStart: (operation: Promise<unknown>) => Promise<string | null>;
  /**
   * Codex answered `turn/start` without naming its turn: the execution learned it from `turn/started`, and the session
   * owns it until its terminal; with `null`, a native turn may run that nothing names, so no close can see it end.
   */
  readonly adoptStartedTurn: (providerTurnId: string | null) => void;
  readonly completeNativeTurn: (providerTurnId: string) => void;
  /**
   * Resolves once Codex ended the native turn an earlier execution started, read or not; rejects with the
   * signal's reason when `signal` aborts first. A wait that begins reports one diagnostic.
   */
  readonly previousTurnEnd: (signal: AbortSignal) => Promise<void>;
  readonly finishExecution: () => void;
}
