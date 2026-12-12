// ------------------------------------------------------------------------------------------------
//                nativeCallbacks.ts - Codex requests only the provider answers, answered as they arrive - Dependencies: mapperRequests, resolutionCodec
// ------------------------------------------------------------------------------------------------

import { CODEX_SURFACED_REQUEST_METHODS } from '../mapperRequests.js';
import { isCodexAppServerRequest, type CodexAppServerInboundMessage, type CodexAppServerResponse } from '../protocol.js';
import { codexUnsurfacedRequestReply } from '../resolutionCodec.js';
import { CODEX_CURRENT_TIME_READ_METHOD } from '../turn/requestRouting.js';

/**
 * A request whose method no application answers gets the provider's reply as soon as it arrives, whether
 * or not anything reads the session: the session clock's time, the refusal Codex documents for it, or, for
 * a method the provider does not know (a reserved `$/` one included), JSON-RPC method-not-found. The
 * request still reaches its reader, which reports the refusal.
 */
export function codexNativeCallbackReply(message: CodexAppServerInboundMessage, now: Date): CodexAppServerResponse | undefined {
  if (!isCodexAppServerRequest(message) || CODEX_SURFACED_REQUEST_METHODS.has(message.method)) return undefined;
  if (message.method === CODEX_CURRENT_TIME_READ_METHOD) {
    return { id: message.id, result: { currentTimeAt: Math.floor(now.getTime() / 1_000) } };
  }
  return codexUnsurfacedRequestReply(message).response;
}
