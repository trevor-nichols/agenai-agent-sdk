// ------------------------------------------------------------------------------------------------
//                transport.ts - Codex app-server transport contracts and fixtures
// ------------------------------------------------------------------------------------------------

import type {
  CodexAppServerInboundMessage,
  CodexAppServerOutboundMessage,
  CodexJsonValue,
} from './protocol.js';
import type { CodexCallOutcome } from './client/contracts.js';
import type { CodexLocalRequirements } from './managedRequirements.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

/** Where one process's own `config/read` reads, how long its output waits for it, and who reads it if it cannot. */
export interface CodexTransportConfiguration {
  /** System policy read before a real process was launched. */
  readonly managedPolicy?: {
    readonly local: CodexLocalRequirements | undefined;
    readonly readRequirements: (read: () => Promise<void>) => Promise<void>;
    readonly learnBrowser: (requirements: Readonly<Record<string, unknown>>) => void;
    readonly learnFallback: () => void;
  };
  readonly cwd: string;
  /** Codex's home for this process, where it keeps the plugins whose MCP servers it loads and its own stores. */
  readonly codexHome?: string;
  /** Canonical instance home pinned before any process or launcher could change it. */
  readonly verifiedHome?: string;
  /** The environment Codex receives, which names the stores it reads beyond its home; never part of the transport's data. */
  readonly environment?: () => Readonly<Record<string, string | undefined>>;
  /** The provider gave this process its API key, so Codex's in-memory login is one the provider knows. */
  readonly apiKey?: boolean;
  /** How long the opening read's wait lasts from its send, however long the handshake took; it never fails the process. */
  readonly boundMs?: number;
}

export interface CodexAppServerTransport {
  /** Observe a single turn in native wire order, before either receive queue. */
  readonly selection?: import('./turn/selectionWatch.js').CodexSelectionWatch;
  /** Recheck host authority before a verified login and end its deadline only after confirmation. */
  readonly assertAccountCurrent?: (scope?: 'controls') => void;
  readonly guardAccountReads?: (accept: (result: CodexJsonValue) => boolean) => void;
  readonly verifyAuthority?: () => void;
  readonly finishVerifiedLogin?: () => void;
  /** Process-owned API key for one ephemeral bootstrap; never present for account-backed transports. */
  readonly takeApiKey?: () => string | undefined;
  /** The failure that already ended the process, so a request is known not to start. */
  readonly failure?: () => Error | null;
  /** A turn waits for Codex to end an earlier turn it still runs; `onDiagnostic` hears it once per waiting turn. */
  readonly turnWaitingForPrevious?: () => void;
  /** Codex did not answer work after its handshake within the request timeout; `onDiagnostic` hears it once per process. */
  readonly requestTimedOut?: () => void;
  readonly additiveFieldIgnored?: (fieldPath: readonly string[]) => void;
  /** The opening read settled, however it ended: the process's held stderr and diagnostics leave now. */
  readonly settleStartup?: () => void;
  /** Every process reads its own configuration right after `initialize`; its opening and Codex's failures wait for it. */
  readonly configuration?: CodexTransportConfiguration;
  /** A content-free report about the process's own read, through the process's ordered diagnostics. */
  readonly reportConfiguration?: (reason: string) => void;
  readonly outputBackpressured?: () => boolean;
  /** Stops reading the pipe and admits every complete frame already read from it. */
  readonly sealOutput?: () => void;
  /** From now every frame is read as it arrives, whatever the backlog the application left unread. */
  readonly readPastBacklog?: () => void;
  readonly controlReceiptProblem?: (reason: string) => void;
  /** The outcome of a call its public callers left, including an interrupt whose native start failed. */
  readonly callSettledAfterWait?: (method: string, outcome: CodexCallOutcome | 'codex_call_not_sent_after_wait') => void;
  /** Takes a frame stdout already accepted without waiting on the pipe. */
  readonly takeAcceptedMessage?: () => CodexAppServerInboundMessage | undefined;
  readonly send: (message: CodexAppServerOutboundMessage) => Promise<void>;
  readonly receive: (signal?: AbortSignal) => Promise<CodexAppServerInboundMessage>;
  readonly close: () => Promise<void>;
  /** Settles once the process's exit is observed, however it ended; never rejects. */
  readonly exited?: () => Promise<void>;
  /** Settles once `close` has stopped the process, before what it does after (a session home's release); never rejects. */
  readonly processClosed?: () => Promise<void>;
}

export interface ScriptedCodexAppServerTransport extends CodexAppServerTransport {
  readonly sentMessages: readonly CodexAppServerOutboundMessage[];
  readonly push: (message: CodexAppServerInboundMessage) => void;
}

// ------------------------------------------------------------------------------------------------
//                Fixture Transport
// ------------------------------------------------------------------------------------------------

export function createScriptedCodexAppServerTransport(
  initialMessages: readonly CodexAppServerInboundMessage[] = [],
): ScriptedCodexAppServerTransport {
  const inbound = [...initialMessages];
  const sent: CodexAppServerOutboundMessage[] = [];
  const pendingReceivers: Array<{
    readonly resolve: (message: CodexAppServerInboundMessage) => void;
    readonly reject: (error: Error) => void;
    readonly signal?: AbortSignal;
    readonly abort: () => void;
  }> = [];
  let closed = false;

  function flush(): void {
    while (inbound.length > 0 && pendingReceivers.length > 0) {
      const receiver = pendingReceivers.shift()!;
      receiver.signal?.removeEventListener('abort', receiver.abort);
      receiver.resolve(inbound.shift()!);
    }
  }

  function rejectPending(error: Error): void {
    while (pendingReceivers.length > 0) {
      const receiver = pendingReceivers.shift()!;
      receiver.signal?.removeEventListener('abort', receiver.abort);
      receiver.reject(error);
    }
  }

  return {
    get sentMessages() {
      return sent;
    },
    takeAcceptedMessage: () => inbound.shift(),
    async send(message) {
      if (closed) {
        throw new Error('Codex fixture transport is closed.');
      }
      sent.push(message);
    },
    receive(signal) {
      if (inbound.length > 0) {
        return Promise.resolve(inbound.shift()!);
      }
      if (closed) {
        return Promise.reject(new Error('Codex fixture transport is closed.'));
      }
      if (signal?.aborted) {
        return Promise.reject(new Error('Codex fixture transport receive aborted.'));
      }

      return new Promise<CodexAppServerInboundMessage>((resolve, reject) => {
        const abort = () => {
          const index = pendingReceivers.findIndex((receiver) => receiver.abort === abort);
          if (index >= 0) pendingReceivers.splice(index, 1);
          reject(new Error('Codex fixture transport receive aborted.'));
        };
        pendingReceivers.push({ resolve, reject, signal, abort });
        signal?.addEventListener('abort', abort, { once: true });
      });
    },
    async close() {
      closed = true;
      rejectPending(new Error('Codex fixture transport is closed.'));
    },
    push(message) {
      if (closed) {
        throw new Error('Codex fixture transport is closed.');
      }
      inbound.push(message);
      flush();
    },
  };
}
