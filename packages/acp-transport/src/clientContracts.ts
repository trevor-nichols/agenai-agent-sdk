// ------------------------------------------------------------------------------------------------
//                clientContracts.ts - Public ACP client contracts - Dependencies: streams/protocol
// ------------------------------------------------------------------------------------------------

import type { Readable, Writable } from 'node:stream';

import type { AcpExtensionRegistry } from './extensions.js';
import type { AcpRemoteError } from './errors.js';
import type { AcpJsonValue } from './json.js';
import type { AcpProtocolLimits } from './limits.js';
import type { AcpRequestId } from './protocol.js';
import type { AcpSchemaChannel, AcpSchemaProfile } from './schema.js';

export interface AcpReverseRequestContext {
  readonly id: AcpRequestId;
  readonly method: string;
  readonly params: AcpJsonValue | undefined;
  readonly signal: AbortSignal;
  /** Fulfills after this handler and its actual response write settle. Observe without awaiting inside the handler. */
  readonly settled: Promise<void>;
  /** Check a normal result synchronously at the writer. A false return, throw or canceled signal substitutes -32800. */
  readonly onBeforeResponseWrite?: (guard: () => boolean) => void;
  /** Registers an observer for the successful write of this handler's exact reply. Transport fallback errors do not invoke it. */
  readonly onResponseWritten?: (observer: () => void) => void;
}

export type AcpReverseRequestHandler = (
  context: AcpReverseRequestContext,
) => AcpJsonValue | Promise<AcpJsonValue>;

export interface AcpNotificationContext {
  readonly method: string;
  readonly params: AcpJsonValue | undefined;
}

export type AcpNotificationHandler = (
  context: AcpNotificationContext,
) => void | Promise<void>;

export type AcpResponseReceived =
  | Readonly<{ kind: 'result'; result: AcpJsonValue }>
  | Readonly<{ kind: 'error'; error: AcpRemoteError }>;

export interface AcpRequestDispatchContext {
  readonly requestId: AcpRequestId;
}

export type AcpUnknownExtensionPolicy = 'reject' | 'standard';

export type AcpUnmatchedResponsePolicy = 'fatal' | 'ignore';
export type AcpAdditiveInbound = 'envelope_field' | 'notification_method' | 'notification_variant' | 'response_variant' | 'prompt_stop_reason'
  | 'reverse_request_variant' | 'reverse_method';

export interface CreateAcpClientOptions {
  readonly stdout: Readable;
  readonly stdin: Writable;
  readonly stderr?: Readable;
  readonly schemaChannel: AcpSchemaChannel;
  readonly schemaProfile?: AcpSchemaProfile;
  /** Defaults to reject; standard ignores unknown extension notifications and rejects their requests. */
  readonly unknownExtensionPolicy?: AcpUnknownExtensionPolicy;
  /** Opt in to ignoring additive session/update kinds. Known payloads stay schema-validated. */
  readonly unknownSessionUpdates?: 'ignore' | 'fatal';
  readonly onUnknownSessionUpdate?: () => void;
  /** Permit additive enum values and nested discriminator tags in otherwise valid session updates. */
  readonly additiveSessionUpdateVariants?: Readonly<{ onAccepted: () => void }>;
  /** Called without native content when standard policy ignores an extension notification. */
  readonly onUnknownExtensionNotification?: () => void;
  /** Opt in to ignoring well-formed additive ACP notification methods. */
  readonly additiveNotificationMethods?: Readonly<{ onIgnored: () => void }>;
  /** Accept a new session/prompt stop reason when the rest of the response validates. */
  readonly additivePromptStopReasons?: Readonly<{ onAccepted: () => void }>;
  /** Opt in to additive shapes of all inbound standard messages and method-not-found for new reverse methods. */
  readonly additiveInboundMessages?: Readonly<{
    onAccepted: (kind: AcpAdditiveInbound) => void;
  }>;
  /**
   * Defaults to fatal; ignore drops a response whose ID matches no pending request and records it in
   * `diagnostics()`. A response colliding with a reserved inbound request ID stays fatal.
   */
  readonly unmatchedResponses?: AcpUnmatchedResponsePolicy;
  readonly outboundRequestIdPrefix?: string;
  readonly limits?: Partial<AcpProtocolLimits>;
  readonly reverseRequestHandlers?: Readonly<Record<string, AcpReverseRequestHandler>>;
  readonly notificationHandlers?: Readonly<Record<string, AcpNotificationHandler>>;
  readonly extensions?: AcpExtensionRegistry;
  readonly now?: () => number;
  readonly onFatalError?: (error: Error) => void;
  readonly disposeTransport?: () => void | Promise<void>;
}

interface AcpRequestContextOptions {
  readonly signal?: AbortSignal;
  /** Runs synchronously after local admission, before enqueueing the transport write. */
  readonly onRequestDispatch?: (context: AcpRequestDispatchContext) => void;
  /** Runs synchronously at the head of the write queue, immediately before writing to stdin.
   * Throwing rejects only this request and sends no frame. Opting in also skips a queued request
   * that has already expired or been aborted before reaching the writer. */
  readonly onBeforeWrite?: (context: AcpRequestDispatchContext) => void;
  /** Runs synchronously after response validation, before promise settlement and the next frame. */
  readonly onResponseReceived?: (response: AcpResponseReceived) => void;
}

export type AcpRequestOptions = AcpRequestContextOptions & (
  | Readonly<{ lifetime?: 'bounded'; timeoutMs?: number; deadlineAt?: number | Date }>
  | Readonly<{ lifetime: 'until_settled'; timeoutMs?: never; deadlineAt?: never }>
);

export interface AcpClientCloseResult {
  readonly kind: 'disposed' | 'peer_closed' | 'fatal';
  readonly error?: Error;
}

export interface AcpClient {
  readonly request: (
    method: string,
    params: AcpJsonValue,
    options?: AcpRequestOptions,
  ) => Promise<AcpJsonValue>;
  readonly notify: (method: string, params: AcpJsonValue) => Promise<void>;
  /** Redacted stderr lines, then the transport's own notes; empty once the client closes. */
  readonly diagnostics: () => readonly string[];
  readonly closed: Promise<AcpClientCloseResult>;
  readonly dispose: () => Promise<void>;
}
