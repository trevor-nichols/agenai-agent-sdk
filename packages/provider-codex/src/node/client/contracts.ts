// ------------------------------------------------------------------------------------------------
//                contracts.ts - Codex app-server client options, inputs and request errors - Dependencies: protocol, transport
// ------------------------------------------------------------------------------------------------

import type { AgentProviderExecutionStartedObserver } from "@agen-ai/agent-runtime";

import type {
  CodexAppServerInboundMessage,
  CodexJsonObject,
  CodexJsonRpcId,
  CodexJsonValue,
} from "../protocol.js";
import type { CodexAppServerTransport } from "../transport.js";
import type { CodexDisplay } from '../displayText.js';
import type { CodexCallWaiters, CodexCallWaitState } from './joinedCall.js';


// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface CodexAppServerClientOptions {
  readonly transport: CodexAppServerTransport;
  readonly clientName?: string;
  readonly clientTitle?: string;
  readonly clientVersion?: string;
  readonly idPrefix?: string;
  readonly onAccountQuotaNotification?: (params: unknown) => void;
  /** The session clock Codex reads with `currentTime/read`. */
  readonly now?: () => Date;
  /** Replaces the credentials the provider supplied in the text of Codex's JSON-RPC errors. */
  readonly display?: CodexDisplay;
}

export interface CodexReplyOwner {
  readonly method: string;
  readonly waiters: CodexCallWaiters<'reply'>;
}

export interface CodexAppServerRequestOptions {
  /** For a shared RPC, the public callers still awaiting its receipt. */
  readonly waiters?: CodexCallWaiters;
  /** Codex settled the call after its callers left; `true` when the operation reports that outcome itself instead. */
  readonly onSettledAfterWait?: (outcome: CodexCallOutcome) => boolean | void;
  /**
   * Codex settled the call with no report owed yet, ahead of the operation's receipt (its callers still waited, or none
   * had joined): `report` makes the late report, for an operation that finds at its receipt that someone is owed it.
   */
  readonly onSettledDuringWait?: (report: () => void) => void;
  /** Returns a provisional result once the write succeeds if unread output prevents reading the receipt. */
  readonly onReceiptDeferred?: () => void;
  readonly onDeferredReceipt?: (value: CodexJsonValue) => void;
  readonly onDeferredRefusal?: () => void;
  readonly onDeferredLoss?: () => void;
  readonly signal?: AbortSignal;
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
  /** The settings restore that runs before the client's seal: the only requests written while it runs. */
  readonly beforeSeal?: boolean;
  /** A read-only selection probe has no late result or effect to reconcile. */
  readonly selectionProbe?: boolean;
  /** The request passed every check and the session's gate. It may now reach Codex. */
  readonly onAdmitted?: (id: CodexJsonRpcId) => void;
  /**
   * Once the request leaves for Codex, the returned promise follows it past `signal`'s abort to Codex's answer or the
   * process's observed exit, for an owner that acts on a late outcome; the caller ends its own wait. Without it the
   * abort rejects the promise at once for an individual request. Joined requests always retain the native receipt.
   * Either way the sent call stays in the ledger; an unsent request is withdrawn.
   */
  readonly keepOnceSent?: boolean;
}

/** The session's gate a client consults at the last synchronous boundary before a frame leaves; it throws to refuse. */
export interface CodexFrameAdmission {
  readonly admit: (method: string, params: unknown, options?: { readonly beforeSeal?: boolean }) => void;
  readonly admitsReply: () => boolean;
  readonly waiters?: CodexCallWaiters;
}

export interface CodexTurnSteerInput extends CodexAppServerRequestOptions {
  readonly threadId: string;
  readonly input: readonly CodexJsonObject[];
  readonly expectedTurnId: string;
  /** Codex puts it on the `userMessage` item that records the input in the running turn. */
  readonly clientUserMessageId?: string;
}

export interface CodexSkillsListInput {
  readonly cwds: readonly string[];
  readonly forceReload?: boolean;
  readonly signal?: AbortSignal;
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
}

export interface CodexPluginInstalledInput {
  readonly cwds?: readonly string[] | null;
  readonly installSuggestionPluginNames?: readonly string[] | null;
  readonly signal?: AbortSignal;
}

export interface CodexPluginReadInput {
  readonly pluginName: string;
  readonly marketplacePath?: string | null;
  readonly remoteMarketplaceName?: string | null;
  readonly signal?: AbortSignal;
}

export interface CodexAppsInstalledInput {
  readonly forceRefresh?: boolean;
  readonly threadId?: string | null;
  readonly signal?: AbortSignal;
}

export interface CodexAppsReadInput {
  readonly appIds: readonly string[];
  readonly includeTools?: boolean;
  readonly threadId?: string | null;
  readonly signal?: AbortSignal;
}

export type CodexMcpServerStatusDetail = "full" | "toolsAndAuthOnly";

export interface CodexMcpServerStatusInput {
  readonly cursor?: string | null;
  readonly detail?: CodexMcpServerStatusDetail | null;
  readonly limit?: number | null;
  readonly threadId?: string | null;
  readonly signal?: AbortSignal;
}

/** Only known capabilities can survive redaction of a native decoder refusal. */
export type CodexLoginVariant = 'apiKey' | 'chatgpt' | 'chatgptDeviceCode';
export type CodexUnoffered = 'method' | 'image_input' | CodexLoginVariant;

export class CodexAppServerRequestError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    message: string,
    readonly data?: CodexJsonValue,
    readonly unoffered?: CodexUnoffered,
    readonly authenticationFailure?: boolean,
  ) {
    super(message);
    this.name = "CodexAppServerRequestError";
  }
}

export interface PendingCodexRequest {
  readonly method: string;
  readonly resolve: (value: CodexJsonValue) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
  /** The caller's abort, which still ends the wait when Codex's error waits for the configuration read. */
  readonly signal?: AbortSignal;
  readonly deferReceipt?: () => void;
  /** The frame left for Codex: only Codex's answer or the process's observed exit settles the call from here. */
  readonly sent: () => boolean;
  /** A joined RPC can serve cleanup alone, with no public caller to receive or leave a receipt. */
  readonly waitState: () => CodexCallWaitState;
  /** Every caller left on its own, never by the runtime's close: no close or disposal observing now takes its report. */
  readonly departedOnItsOwn: () => boolean;
  readonly onSettledAfterWait?: (outcome: CodexCallOutcome) => boolean | void;
  readonly onSettledDuringWait?: (report: () => void) => void;
}

/** How a sent call whose caller stopped waiting settled, reported once with its native method as `operation`. */
export const CODEX_CALL_ANSWERED_AFTER_WAIT = 'codex_call_answered_after_wait';
export const CODEX_CALL_REFUSED_AFTER_WAIT = 'codex_call_refused_after_wait';
export const CODEX_CALL_UNANSWERED_AT_EXIT = 'codex_call_unanswered_at_exit';
export type CodexCallOutcome =
  | 'codex_reply_delivery_unconfirmed'
  | typeof CODEX_CALL_ANSWERED_AFTER_WAIT | typeof CODEX_CALL_REFUSED_AFTER_WAIT | typeof CODEX_CALL_UNANSWERED_AT_EXIT;

export interface QueuedMessageReader {
  readonly resolve: (message: CodexAppServerInboundMessage) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
  readonly abort: () => void;
}

/** Calls whose callers still wait; a call its caller stopped waiting for stays in the ledger without holding capacity. */
export const MAX_TRACKED_CODEX_REQUESTS = 64;
