// ------------------------------------------------------------------------------------------------
//                receivers.ts - Readers waiting for Codex app-server stdout messages - Dependencies: protocol, messageBacklog
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerInboundMessage } from '../protocol.js';
import type { CodexMessageBacklog } from '../messageBacklog.js';
import { CodexAppServerProcessTransportError } from './contracts.js';

// ------------------------------------------------------------------------------------------------
//                Receivers
// ------------------------------------------------------------------------------------------------

export interface CodexInboundReceivers {
  /** Hands buffered messages to waiting readers in arrival order. */
  flush(inbound: CodexMessageBacklog): void;
  rejectAll(error: Error): void;
  wait(signal?: AbortSignal): Promise<CodexAppServerInboundMessage>;
}

export function createCodexInboundReceivers(): CodexInboundReceivers {
  const pendingReceivers: Array<{
    readonly resolve: (message: CodexAppServerInboundMessage) => void;
    readonly reject: (error: Error) => void;
    readonly signal?: AbortSignal;
    readonly abort: () => void;
  }> = [];

  return {
    flush(inbound) {
      while (inbound.size() > 0 && pendingReceivers.length > 0) {
        const receiver = pendingReceivers.shift()!;
        receiver.signal?.removeEventListener('abort', receiver.abort);
        receiver.resolve(inbound.shift()!);
      }
    },
    rejectAll(error) {
      while (pendingReceivers.length > 0) {
        const receiver = pendingReceivers.shift()!;
        receiver.signal?.removeEventListener('abort', receiver.abort);
        receiver.reject(error);
      }
    },
    wait(signal) {
      return new Promise<CodexAppServerInboundMessage>((resolve, reject) => {
        const abort = () => {
          const index = pendingReceivers.findIndex((receiver) => receiver.abort === abort);
          if (index >= 0) pendingReceivers.splice(index, 1);
          reject(new CodexAppServerProcessTransportError(
            'codex_app_server_receive_aborted',
            'Codex app-server process transport receive aborted.',
          ));
        };
        pendingReceivers.push({ resolve, reject, signal, abort });
        signal?.addEventListener('abort', abort, { once: true });
      });
    },
  };
}
