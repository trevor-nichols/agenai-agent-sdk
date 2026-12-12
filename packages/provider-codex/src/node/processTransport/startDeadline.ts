// ------------------------------------------------------------------------------------------------
//                startDeadline.ts - The time Codex has to answer the requests that make it usable - Dependencies: protocol, contracts
// ------------------------------------------------------------------------------------------------

import {
  codexJsonRpcIdKey,
  type CodexAppServerInboundMessage,
  type CodexAppServerOutboundMessage,
} from '../protocol.js';
import type { CodexAuthMode } from '../homeLayout.js';
import { CodexAppServerProcessTransportError, type CodexAppServerStartDeadline } from './contracts.js';

// ------------------------------------------------------------------------------------------------
//                Start Deadline
// ------------------------------------------------------------------------------------------------

export interface CodexStartDeadlineWatch {
  readonly sent: (message: CodexAppServerOutboundMessage) => void;
  /** Sees each line as Codex writes it, so the deadline ends whether or not anyone reads the answer yet. */
  readonly received: (message: CodexAppServerInboundMessage) => void;
  readonly stop: () => void;
  /** The time left before the deadline, while it runs. */
  readonly remainingMs: () => number | undefined;
}

const NO_DEADLINE: CodexStartDeadlineWatch = Object.freeze({ sent() {}, received() {}, stop() {}, remainingMs: () => undefined });

const HANDSHAKE = Object.freeze(['initialize']);
const API_KEY_ACCEPTED = Object.freeze(['account/login/completed']);

/**
 * The handshake, all a start deadline covers: `initialize`, or Codex's API-key login that follows it. Every
 * request after it, the opening's configuration read included, can never fail the process for its time.
 */
export function codexHandshakeEnd(authMode: CodexAuthMode): readonly string[] {
  return authMode === 'api_key' ? API_KEY_ACCEPTED : HANDSHAKE;
}

export function watchCodexStartDeadline(
  deadline: CodexAppServerStartDeadline | undefined,
  expired: (timeoutMs: number) => void,
): CodexStartDeadlineWatch {
  if (deadline === undefined) return NO_DEADLINE;
  const { timeoutMs } = deadline;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new CodexAppServerProcessTransportError(
      'codex_app_server_start_timeout_invalid',
      'startDeadline.timeoutMs must be a positive safe integer.',
      { value: timeoutMs },
    );
  }
  const endsWith = new Set(deadline.endsWith ?? []);
  const awaited = new Set<string>();
  const endsAt = Date.now() + timeoutMs;
  let timer: NodeJS.Timeout | undefined = setTimeout(() => {
    timer = undefined;
    expired(timeoutMs);
  }, timeoutMs);
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
    awaited.clear();
  };

  return Object.freeze({
    sent(message: CodexAppServerOutboundMessage) {
      if (timer === undefined || !('method' in message) || !('id' in message) || !endsWith.has(message.method)) return;
      const key = codexJsonRpcIdKey(message.id);
      if (key !== undefined) awaited.add(key);
    },
    received(message: CodexAppServerInboundMessage) {
      if (timer === undefined) return;
      if ('method' in message) {
        if (!('id' in message) && endsWith.has(message.method)) stop();
        return;
      }
      const key = 'id' in message ? codexJsonRpcIdKey(message.id) : undefined;
      if (key !== undefined && awaited.has(key)) stop();
    },
    stop,
    remainingMs: () => timer === undefined ? undefined : Math.max(0, endsAt - Date.now()),
  });
}
