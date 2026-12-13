// ------------------------------------------------------------------------------------------------
//                requestRouting.ts - Which Codex messages a turn surfaces, answers natively or holds
// ------------------------------------------------------------------------------------------------

import { CODEX_RAW_DISPLAY, withCodexDisplay } from '../displayText.js';
import { createCodexRuntimeEvent } from '../mapperEvent.js';
import { codexCollaborationItemEvents } from '../mapperNativeItems.js';
import { CODEX_SURFACED_REQUEST_METHODS } from '../mapperRequests.js';
import type { CodexMappedMessage, CodexRuntimeMappingContext, CodexSessionObservations } from '../mapperTypes.js';
import {
  codexRecord,
  codexString,
  isCodexAppServerNotification,
  type CodexAppServerInboundMessage,
  type CodexAppServerRequest,
} from '../protocol.js';
import { codexUnsurfacedRequestReply, type CodexUnsurfacedRequestReply } from '../resolutionCodec.js';

/** Recent native resolutions kept while the reader catches up to the corresponding requests. */
export const CODEX_QUEUED_REQUEST_LIMIT = 64;

/** A subagent can outlive the turn that spawned it; a later collaboration item from any session thread travels with the current turn. */
export function codexLateCollaborationUpdate(
  message: CodexAppServerInboundMessage,
  context: CodexRuntimeMappingContext,
  observations: CodexSessionObservations,
): CodexMappedMessage {
  if (!isCodexAppServerNotification(message) || (message.method !== 'item/started' && message.method !== 'item/completed')) {
    return { events: [] };
  }
  const params = codexRecord(message.params);
  if (!observations.threads.includes(codexString(params.threadId) ?? '')) return { events: [] };
  const method = message.method;
  return { events: withCodexDisplay(context.display ?? CODEX_RAW_DISPLAY,
    () => codexCollaborationItemEvents(method, params, context, { observations })) };
}

/**
 * Every approval and question surfaces in the turn reading it, whatever thread or turn Codex sent it from
 * (a subagent's, an earlier turn's, a thread the session never saw), carrying Codex's own identifiers; only
 * the turn's end or the session's close cancels it.
 */
export function codexRequestSurfacesInTurn(
  message: CodexAppServerRequest,
  _providerTurnId: string,
  _context: CodexRuntimeMappingContext,
  _observations: CodexSessionObservations,
): boolean {
  return CODEX_SURFACED_REQUEST_METHODS.has(message.method);
}

const UNSURFACED_WARNINGS: Readonly<Record<CodexUnsurfacedRequestReply['outcome'], Readonly<{ code: string; message: string }>>> = {
  canceled: {
    code: 'codex_request_canceled',
    message: 'Codex asked for a response the session could not hold; the provider answered with Codex\'s own cancel.',
  },
  tool_unavailable: {
    code: 'codex_dynamic_tool_unavailable',
    message: 'Codex called a client dynamic tool this session does not provide; the provider answered that no client handler is registered.',
  },
  unsupported: {
    code: 'codex_request_unsupported',
    message: 'Codex sent a request the provider does not handle; the provider answered that the method is not supported.',
  },
};

/** Codex's request to read the client's clock: the provider's host owns that clock. */
export const CODEX_CURRENT_TIME_READ_METHOD = 'currentTime/read';

/**
 * Codex's own callbacks receive a definitive answer at ingress. The turn reports a failed dynamic tool
 * call or a method-not-found response as a warning. The clock read carries no application-facing event.
 */
export function codexUnsurfacedRequest(message: CodexAppServerRequest, context: CodexRuntimeMappingContext): CodexMappedMessage {
  return withCodexDisplay(context.display ?? CODEX_RAW_DISPLAY, () => unsurfacedRequest(message, context));
}

function unsurfacedRequest(message: CodexAppServerRequest, context: CodexRuntimeMappingContext): CodexMappedMessage {
  if (message.method === CODEX_CURRENT_TIME_READ_METHOD) {
    return { events: [] };
  }
  const params = codexRecord(message.params);
  const { outcome, response } = codexUnsurfacedRequestReply(message);
  return {
    nativeResponses: [response],
    events: [createCodexRuntimeEvent(context, message.method, { ...params, jsonRpcId: message.id }, {
      type: 'runtime.warning',
      payload: { ...UNSURFACED_WARNINGS[outcome], context: { operation: message.method, component: 'codex_app_server' } },
    })],
  };
}
