// ------------------------------------------------------------------------------------------------
//                continuity.ts - Observe account transitions in native frame order, ahead of client backlogs
// ------------------------------------------------------------------------------------------------

import { MAX_TRACKED_CODEX_REQUESTS } from '../client/contracts.js';
import type { CodexAuthMode } from '../homeLayout.js';
import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage, CodexJsonRpcId, CodexJsonValue } from '../protocol.js';

const AUTHENTICATION_CHANGES = new Set([
  'account/updated', 'account/login/completed', 'account/gatewayOAuth/changed', 'account/chatgptAuthTokens/refresh',
  'modelProvider/authRecoveryStarted', 'modelProvider/authRecoveryCompleted',
]);

/** Once lost, continuity cannot be restored by a later matching account on the same connection. */
export function watchCodexAccount(route: CodexAuthMode) {
  let changed = false;
  let catalogChanged = false;
  let firstRead: CodexJsonRpcId | undefined;
  const reads = new Set<CodexJsonRpcId>();
  let acceptsAccount: ((result: CodexJsonValue) => boolean) | undefined;
  let statusPending = true;
  let loginPending = false;
  return {
    guardReads(accept: (result: CodexJsonValue) => boolean) {
      if (acceptsAccount && acceptsAccount !== accept) throw new Error('account_changed');
      acceptsAccount = accept;
    },
    sent(frame: CodexAppServerOutboundMessage) {
      if (!('method' in frame && 'id' in frame)) return;
      if (frame.method === 'account/read') {
        firstRead ??= frame.id;
        if (acceptsAccount) {
          // An abandoned RPC can still return evidence. Never let those reads grow without a bound.
          if (reads.size >= MAX_TRACKED_CODEX_REQUESTS) {
            changed = true;
            throw new Error('account_changed');
          }
          reads.add(frame.id);
        }
      }
      if (route === 'api_key' && frame.method === 'account/login/start' && frame.params?.type === 'apiKey') {
        loginPending = true;
      }
    },
    received(frame: CodexAppServerInboundMessage) {
      if (!('method' in frame)) {
        // Observe the answer before the RPC waiter's continuation, even if its caller already left.
        if (reads.delete(frame.id) && 'result' in frame && !acceptsAccount?.(frame.result)) changed = true;
        if (firstRead !== undefined && frame.id === firstRead) statusPending = false;
        return;
      }
      // Latch at ingress, even when a pending callback has left notifications in the receive queue.
      if (frame.method === 'model/list/changed') catalogChanged = true;
      if (!AUTHENTICATION_CHANGES.has(frame.method)) return;
      // The API key login has one native completion followed by its matching status. The login reader
      // separately checks success and the account. A ChatGPT startup can announce its initial status too.
      if (frame.method === 'account/login/completed' && frame.params?.loginId != null && frame.params.success === false) return;
      if (loginPending && frame.method === 'account/login/completed' && frame.params?.loginId === null) {
        loginPending = false;
        return;
      }
      const expected = route === 'chatgpt' ? 'chatgpt' : 'apikey';
      if (statusPending && frame.method === 'account/updated' && frame.params?.authMode === expected) {
        statusPending = false;
        return;
      }
      changed = true;
    },
    assertCurrent(scope?: 'controls') {
      if (changed) throw new Error('account_changed');
      if (scope === 'controls' && catalogChanged) throw new Error('codex_control_catalog_changed');
    },
  };
}
