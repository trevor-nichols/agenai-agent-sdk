// ------------------------------------------------------------------------------------------------
//                mapperTypes.ts - Codex mapper contracts - Dependencies: runtime adapter
// ------------------------------------------------------------------------------------------------

import type {
  AgentContextCompactionTrigger,
  AgentError,
  AgentItemId,
  AgentJsonValue,
  AgentSessionId,
  AgentStructuredOutputResult,
  AgentTurnId,
} from '@agen-ai/agent-protocol';
import type { AgentProviderArtifactOutput } from '@agen-ai/agent-runtime';
import type { ProviderMappedProviderObservation } from '@agen-ai/provider-kit';
import type { CodexCollaborationGraph } from './collaboration.js';
import type { CodexContextUsage } from './contextUsage.js';
import type { CodexDisplay, CodexPublishedText } from './displayText.js';
import type { CodexGeneratedImages } from './generatedImages.js';
import type { CodexAppServerResponse, CodexJsonRpcId } from './protocol.js';
import type { CodexMcpFieldBounds } from './requestAnswers.js';
import type { CodexSessionNativeSettings } from './session/nativeSettings.js';
import type { CodexSessionOwner } from './session/sessionOwner.js';
import type { CodexSessionThreads } from './sessionThreads.js';
import type { CodexSessionVerification } from './verification/admission.js';

// ------------------------------------------------------------------------------------------------
//                Mapping Scope And Results
// ------------------------------------------------------------------------------------------------

export type CodexMcpFieldResponse = Readonly<{
  property: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'choice' | 'choices' | 'action';
  choices?: Readonly<Record<string, string>>;
  /** For an action, the whole reply a choice sends where Codex's client sends more than `{action}`. */
  replies?: Readonly<Record<string, AgentJsonValue>>;
  bounds?: CodexMcpFieldBounds;
}>;

export type CodexMcpProperty = Readonly<{
  name: string;
  type: Exclude<CodexMcpFieldResponse['type'], 'action'>;
  required: boolean;
  values: readonly string[];
  bounds?: CodexMcpFieldBounds;
}>;

export type CodexMcpFormProperty = CodexMcpProperty & Readonly<{
  display: {
    path: string;
    title?: CodexPublishedText;
    description?: CodexPublishedText;
    optionLabels: readonly (CodexPublishedText | undefined)[];
  };
}>;

export type CodexMcpOverflowProperty = CodexMcpProperty & Readonly<{ choiceAliases: Readonly<Record<string, string>> }>;

export interface CodexProviderRequestContext {
  readonly version: 1;
  readonly providerResponseId?: string | number;
  /**
   * Codex's own value for each offered option, as option id and value pairs, never keyed by option id: an id
   * can be Codex's own decision name, and the runtime redacts provider data under a key that looks sensitive.
   * The codec builds each method's response shape.
   */
  readonly approvalDecisions?: readonly (readonly [optionId: string, decision: AgentJsonValue])[];
  /** Codex's own value for a canceled request. */
  readonly approvalCancel?: AgentJsonValue;
  /** Codex's own value when the person cancels the prompt, where Codex's client sends a different one. */
  readonly userCancel?: AgentJsonValue;
  /** What a permissions prompt asked for. */
  readonly approvalPermissions?: AgentJsonValue;
  readonly mcpFields?: Readonly<Record<string, CodexMcpFieldResponse>>;
  /** Private native schema and the JSON field's public-to-native key and choice maps. */
  readonly mcpProperties?: readonly CodexMcpFormProperty[];
  readonly mcpOverflow?: Readonly<{ fieldId: string; properties: Readonly<Record<string, CodexMcpOverflowProperty>> }>;
  readonly fieldResponseIds?: Readonly<Record<string, string>>;
  /** Every question id in Codex's order with the field that asks it, `null` for one beyond the field limit. */
  readonly questionFields?: readonly (readonly [questionId: string, fieldId: string | null])[];
  readonly fieldChoiceResponses?: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  readonly requiredFieldIds?: readonly string[];
  readonly freeformFieldIds?: readonly string[];
}

export type CodexRequestType = 'approval' | 'user_input' | 'mcp_elicitation';

/** Session-scoped native state that outlives any one materialization of the Codex thread. */
export interface CodexSessionObservations {
  readonly verification?: CodexSessionVerification;
  readonly collaboration: CodexCollaborationGraph;
  readonly contextUsage?: CodexContextUsage;
  readonly generatedImages: CodexGeneratedImages;
  readonly hookNames: Map<string, string>;
  /** The first known type of each native item in its owning thread. */
  readonly itemTypes?: Map<string, string>;
  readonly filePreviewEdits?: Map<string, Set<string>>;
  readonly nextChildAggregate?: () => number;
  readonly threads: CodexSessionThreads;
  readonly settings: CodexSessionNativeSettings;
  /** The session's close: its state, deadline and gate, which every process of the session writes through. */
  readonly owner: CodexSessionOwner;
  readonly display: CodexDisplay;
}

export interface CodexRuntimeMappingContext {
  readonly sessionId: AgentSessionId;
  readonly turnId: AgentTurnId;
  readonly providerThreadId: string;
  readonly occurredAt: string;
  readonly workingDirectory: string;
  /** A child-shaped observation whose native relationship never arrived before this turn ended. */
  readonly unattributedThreads?: ReadonlySet<string>;
  /** Absent, Codex text is published as Codex wrote it. */
  readonly display?: CodexDisplay;
}

export interface CodexRuntimeMappingHints {
  readonly structuredOutput?: AgentStructuredOutputResult;
  readonly providerTurnId?: string;
  readonly failureCandidate?: CodexTurnFailureCandidate;
  readonly contextCompactionTrigger?: AgentContextCompactionTrigger;
  readonly resolvedRequestKey?: string;
  readonly observedItemIds?: ReadonlySet<AgentItemId>;
  readonly syntheticApprovalItemIds?: ReadonlySet<AgentItemId>;
  readonly observations?: CodexSessionObservations;
}

export interface CodexTurnFailureCandidate {
  readonly providerThreadId: string;
  readonly providerTurnId: string;
  readonly error: AgentError;
}

/** A subagent's turn ended: its held text and the items it left open settle with it, never with the parent's turn. */
export interface CodexSubagentTurnEnd {
  readonly providerThreadId: string;
  /** Without it the turn's held text ends, and no item is known to be the turn's. */
  readonly providerTurnId?: string;
  readonly settlement: 'canceled' | 'failed';
}

export interface CodexMappedMessage {
  readonly events: readonly ProviderMappedProviderObservation[];
  readonly artifact?: AgentProviderArtifactOutput;
  /** A newly surfaced prompt whose preview follows the observation that freed its slot. */
  readonly following?: CodexMappedMessage;
  readonly pendingRequest?: CodexPendingRequest;
  readonly resolvedProviderRequestId?: string;
  readonly terminal?: 'completed' | 'failed' | 'canceled' | 'waiting_for_request';
  readonly subagentTurnEnd?: CodexSubagentTurnEnd;
  /** Native answers to server requests the session does not surface, sent before the events. */
  readonly nativeResponses?: readonly CodexAppServerResponse[];
}

export interface CodexPendingRequest {
  readonly turnId: AgentTurnId;
  readonly providerRequestId: string;
  readonly providerResponseId: CodexJsonRpcId;
  readonly providerTurnId: string;
  readonly method: string;
  readonly requestKey: string;
  readonly requestType: CodexRequestType;
  readonly providerRequestContext?: CodexProviderRequestContext;
}
