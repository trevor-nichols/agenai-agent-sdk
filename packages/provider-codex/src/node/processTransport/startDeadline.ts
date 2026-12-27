// ------------------------------------------------------------------------------------------------
//                startDeadline.ts - The time Codex has to answer the requests that make it usable - Dependencies: protocol, contracts
// ------------------------------------------------------------------------------------------------

import {
  codexJsonRpcIdKey,
  isCodexAppServerNotification,
  isCodexAppServerRequest,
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
  /** Observes each line before the client can buffer it. */
  readonly received: (message: CodexAppServerInboundMessage) => void;
  readonly stop: () => void;
  /** The time left before the deadline, while it runs. */
  readonly remainingMs: () => number | undefined;
}

const NO_DEADLINE: CodexStartDeadlineWatch = Object.freeze({ sent() {}, received() {}, stop() {}, remainingMs: () => undefined });

const HANDSHAKE = Object.freeze(['initialize']);
const API_KEY_ACCEPTED = Object.freeze(['account/login/completed']);

/** Ordinary handshakes finish on the wire. A verified key needs the client's post-login checks as well. */
export function codexHandshakeEnd(authMode: CodexAuthMode): readonly string[] {
  return authMode === 'api_key' ? API_KEY_ACCEPTED : HANDSHAKE;
}

export function codexStartTimeout(startTimeoutMs: number, stderrBytes?: number): CodexAppServerProcessTransportError {
  return new CodexAppServerProcessTransportError(
    'codex_app_server_start_timeout',
    'Codex app-server did not answer within its start timeout.',
    { startTimeoutMs, ...(stderrBytes === undefined ? {} : { stderrBytes }) },
  );
}

export function watchCodexStartDeadline(
  deadline: CodexAppServerStartDeadline | undefined,
  expired: (timeoutMs: number) => void,
  verifiedApiKey = false,
): CodexStartDeadlineWatch {
  if (deadline === undefined && !verifiedApiKey) return NO_DEADLINE;
  const timeoutMs = deadline?.timeoutMs;
  if (deadline !== undefined && (!Number.isSafeInteger(timeoutMs) || deadline.timeoutMs <= 0)) {
    throw new CodexAppServerProcessTransportError(
      'codex_app_server_start_timeout_invalid',
      'startDeadline.timeoutMs must be a positive safe integer.',
      { value: timeoutMs },
    );
  }
  const endsWith = new Set(deadline?.endsWith);
  const awaited = new Set<string>();
  const endsAt = Date.now() + (timeoutMs ?? 0);
  let awaitingLogin = verifiedApiKey;
  let timer = timeoutMs === undefined ? undefined : setTimeout(() => {
    timer = undefined;
    expired(timeoutMs);
  }, timeoutMs);
  // A synchronous callback can run past the deadline before Node dispatches the timer.
  const checkTime = () => {
    if (timer !== undefined && timeoutMs !== undefined && Date.now() >= endsAt) throw codexStartTimeout(timeoutMs);
  };
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
    awaitingLogin = false;
    awaited.clear();
  };

  return Object.freeze({
    sent(message: CodexAppServerOutboundMessage) {
      if (!isCodexAppServerRequest(message)) return;
      if (verifiedApiKey) {
        checkTime();
        if (message.method === 'account/login/start' && message.params?.type === 'apiKey') awaitingLogin = false;
        return;
      }
      if (timer === undefined || !endsWith.has(message.method)) return;
      const key = codexJsonRpcIdKey(message.id);
      if (key !== undefined) awaited.add(key);
    },
    received(message: CodexAppServerInboundMessage) {
      if (verifiedApiKey) {
        checkTime();
        // API-key completions have no login id. Reject stale ones before a client can buffer and reuse them.
        if (awaitingLogin && isCodexAppServerNotification(message) && message.method === 'account/login/completed'
          && message.params?.loginId == null) {
          throw new CodexAppServerProcessTransportError(
            'codex_api_key_login_completion_invalid',
            'Codex reported a login completion before the API-key login request.',
          );
        }
        return;
      }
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
