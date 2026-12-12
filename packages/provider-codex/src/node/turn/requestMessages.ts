// ------------------------------------------------------------------------------------------------
//                requestMessages.ts - Turn and resolved request identities read from Codex messages - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import type { CodexMappedMessage } from '../mapperTypes.js';
import {
  codexJsonRpcIdKey, codexRecord, codexTurnId, isCodexAppServerNotification, isCodexAppServerResponse, type CodexAppServerInboundMessage,
} from '../protocol.js';

export function turnIdFromMessage(
  message: CodexAppServerInboundMessage,
): string | null {
  if (isCodexAppServerResponse(message)) return null;
  return codexTurnId(message.params) ?? null;
}

export const TURN_TERMINALS = new Set<CodexMappedMessage['terminal']>(['completed', 'failed', 'canceled']);

/** The type-keeping key of the request a `serverRequest/resolved` names, so `1` and `"1"` stay distinct. */
export function resolvedRequestKeyFromMessage(
  message: CodexAppServerInboundMessage,
): string | null {
  if (
    !isCodexAppServerNotification(message) ||
    message.method !== "serverRequest/resolved"
  ) {
    return null;
  }

  return codexJsonRpcIdKey(codexRecord(message.params).requestId) ?? null;
}
