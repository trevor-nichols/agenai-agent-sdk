// ------------------------------------------------------------------------------------------------
//                requests.ts - Codex server requests and late subagent items within an AgenAI turn
// ------------------------------------------------------------------------------------------------

import { codexNativeReference } from '../nativeReference.js';
import type { AgentProviderRefs, AgentStructuredOutputResult } from '@agen-ai/agent-protocol';

import type { CodexAppServerClient } from '../client.js';
import { mapCodexAppServerMessage } from '../mapper.js';
import { createCodexRuntimeEvent } from '../mapperEvent.js';
import { codexRequestSubjectApproval } from '../mapperRequests.js';
import type { CodexMappedMessage, CodexPendingRequest, CodexRuntimeMappingContext, CodexSessionObservations, CodexTurnFailureCandidate } from '../mapperTypes.js';
import {
  codexJsonRpcIdKey,
  codexRecord,
  codexString,
  isCodexAppServerNotification,
  isCodexAppServerRequest,
  type CodexAppServerInboundMessage,
  type CodexAppServerRequest,
} from '../protocol.js';
import { codexCanceledResponse, codexResponsePayloadForResolution, codexUnsurfacedRequestResponse } from '../resolutionCodec.js';
import type { CodexTurnRequests } from './contracts.js';
import { codexBeforeTerminal, codexTurnFlush } from './flush.js';
import { createCodexItemPublication } from './publicationQueue.js';
import { TURN_TERMINALS, resolvedRequestKeyFromMessage, turnIdFromMessage } from './requestMessages.js';
import {
  CODEX_QUEUED_REQUEST_LIMIT,
  codexLateCollaborationUpdate,
  codexRequestSurfacesInTurn,
  codexUnsurfacedRequest,
} from './requestRouting.js';

const pendingKey = (pending: CodexPendingRequest) => codexJsonRpcIdKey(pending.providerResponseId) ?? '';

export function createCodexTurnRequests(
  client: CodexAppServerClient,
  observations: CodexSessionObservations,
): CodexTurnRequests {
  /** Keyed by `codexJsonRpcIdKey`, so Codex's request ids keep their JSON-RPC type. */
  const pendingRequests = new Map<string, CodexPendingRequest>();
  const providerRequestTurnIds = new Map<string, string>();
  /** The owning thread, turn and item Codex named for each open request, which its withdrawal carries too. */
  const requestRefs = new Map<string, AgentProviderRefs | undefined>();
  /** Requests the provider answered, until Codex resolves them, with the request key each opened under. */
  const locallyResponded = new Map<string, string>();
  const publication = createCodexItemPublication();
  /**
   * A session answers one request at a time, and none before its turn started (the runtime refuses turn
   * data before `turn.started`, and requests that arrived between turns are read first); they wait here,
   * in arrival order.
   */
  const queuedRequests: CodexAppServerRequest[] = [];
  /** Codex resolved these before their request was read (it was held, then restored); they never open. */
  const resolvedBeforeRead = new Set<string>();
  let startedProviderTurnId: string | null = null;
  let failureCandidate: CodexTurnFailureCandidate | undefined;
  const hasOpenRequest = (providerTurnId: string) =>
    [...pendingRequests.keys()].some((key) => providerRequestTurnIds.get(key) === providerTurnId);
  const canOpenRequest = (providerTurnId: string) => startedProviderTurnId === providerTurnId && !hasOpenRequest(providerTurnId);
  const forget = (key: string) => {
    pendingRequests.delete(key);
    providerRequestTurnIds.delete(key);
    requestRefs.delete(key);
  };

  const mapMessage = (
    message: CodexAppServerInboundMessage,
    providerTurnId: string,
    context: () => CodexRuntimeMappingContext,
    structuredOutput?: AgentStructuredOutputResult,
  ): CodexMappedMessage => {
    const resolvedKey = resolvedRequestKeyFromMessage(message);
    const resolvedRequestKey = resolvedKey === null ? undefined : pendingRequests.get(resolvedKey)?.requestKey;
    const route = publication.route(message, context());
    if (route.dropped) return { events: [...route.notices] };
    const mapped = route.map(() => mapCodexAppServerMessage(message, context(), {
      observedItemIds: publication.observedItemIds,
      syntheticApprovalItemIds: publication.syntheticApprovalItemIds,
      observations,
      providerTurnId,
      ...(structuredOutput === undefined ? {} : { structuredOutput }),
      ...(failureCandidate ? { failureCandidate } : {}),
      ...(resolvedRequestKey ? { resolvedRequestKey } : {}),
    }));
    for (const { event } of mapped.events) {
      if (event.type === 'runtime.error' && isCodexAppServerNotification(message) && message.method === 'error' && event.providerRefs?.conversationId === codexNativeReference(context().providerThreadId)) {
        failureCandidate = { providerThreadId: context().providerThreadId, providerTurnId, error: event.payload.error };
      } else if (event.type === 'runtime.retrying' || event.type === 'turn.completed') {
        failureCandidate = undefined;
      }
    }
    const nativeItem = isCodexAppServerNotification(message)
      && (message.method === 'item/started' || message.method === 'item/completed');
    const flushedChild = mapped.subagentTurnEnd
      ? codexTurnFlush(publication, { kind: 'subagent_turn', ...mapped.subagentTurnEnd }, context()) : [];
    const events = [...route.notices, ...publication.accept(mapped.events, context(), {
      nativeItem,
      opensApproval: mapped.pendingRequest?.requestType === 'approval',
      requestSubject: isCodexAppServerRequest(message) && codexRequestSubjectApproval(message.method, codexRecord(message.params)),
    })];
    if (mapped.pendingRequest) {
      const pending = mapped.pendingRequest;
      const key = pendingKey(pending);
      locallyResponded.delete(key);
      pendingRequests.set(key, pending);
      providerRequestTurnIds.set(key, providerTurnId);
      requestRefs.set(key, mapped.events.find(({ event }) => event.type === 'request.opened')?.event.providerRefs);
      client.claimRequest(pending.providerResponseId, providerTurnId,
        { id: pending.providerResponseId, result: codexCanceledResponse(pending) });
    }
    if (resolvedKey !== null && resolvedRequestKey) forget(resolvedKey);
    return { ...mapped, events: [...flushedChild, ...events] };
  };
  const subagentNotification = (message: CodexAppServerInboundMessage, context: CodexRuntimeMappingContext) => {
    if (!isCodexAppServerNotification(message) || message.method === 'serverRequest/resolved') return false;
    const thread = codexString(codexRecord(message.params).threadId);
    return thread !== undefined && (observations.threads.isSubagent(thread) || context.unattributedThreads?.has(thread) === true);
  };
  const lateUpdate = (message: CodexAppServerInboundMessage, context: () => CodexRuntimeMappingContext): CodexMappedMessage => {
    const late = codexLateCollaborationUpdate(message, context(), observations);
    return { ...late, events: publication.accept(late.events, context(), { nativeItem: true }) };
  };
  const mapMessageForTurn = (
    message: CodexAppServerInboundMessage,
    providerTurnId: string,
    context: () => CodexRuntimeMappingContext,
    structuredOutput?: AgentStructuredOutputResult,
  ): CodexMappedMessage => {
    const messageTurnId = turnIdFromMessage(message);
    const resolvedKey = resolvedRequestKeyFromMessage(message);
    if (resolvedKey !== null) {
      const answeredRequestKey = locallyResponded.get(resolvedKey);
      if (answeredRequestKey !== undefined) {
        locallyResponded.delete(resolvedKey);
        forget(resolvedKey);
        return surfaceQueuedRequest({ events: publication.resolved(answeredRequestKey, context()) }, providerTurnId, context);
      }
      // Codex cleared a request that was still waiting: nobody sees it and Codex expects no answer.
      const waiting = queuedRequests.findIndex((request) => codexJsonRpcIdKey(request.id) === resolvedKey);
      if (waiting >= 0) {
        queuedRequests.splice(waiting, 1);
        return { events: [] };
      }
      const requestTurnId = providerRequestTurnIds.get(resolvedKey);
      if (requestTurnId === undefined && !pendingRequests.has(resolvedKey)) {
        if (resolvedBeforeRead.size >= CODEX_QUEUED_REQUEST_LIMIT) resolvedBeforeRead.delete(resolvedBeforeRead.values().next().value!);
        resolvedBeforeRead.add(resolvedKey);
        return { events: [] };
      }
      if (requestTurnId !== providerTurnId || (messageTurnId !== null && messageTurnId !== providerTurnId)) {
        forget(resolvedKey);
        return { events: [] };
      }
    }

    if (isCodexAppServerRequest(message)) {
      // Retired before anyone read it (Codex resolved it, or its turn or execution ended): nobody sees it.
      if (resolvedBeforeRead.delete(codexJsonRpcIdKey(message.id) ?? '') || client.requestRetiredAtIngress(message.id)) return { events: [] };
      if (!codexRequestSurfacesInTurn(message, providerTurnId, context(), observations)) {
        return codexUnsurfacedRequest(message, context());
      }
      if (!canOpenRequest(providerTurnId)) {
        queuedRequests.push(message);
        return { events: [] };
      }
    } else {
      const subagent = subagentNotification(message, context());
      const late = !subagent && messageTurnId !== null && messageTurnId !== providerTurnId;
      if (late) return surfaceQueuedRequest(lateUpdate(message, context), providerTurnId, context);
    }
    const mapped = mapMessage(message, providerTurnId, context, structuredOutput);
    if (mapped.events.some(({ event }) => event.type === 'turn.started')) {
      startedProviderTurnId = providerTurnId;
    }
    if (!TURN_TERMINALS.has(mapped.terminal)) return surfaceQueuedRequest(mapped, providerTurnId, context);
    const withdrawn = withdraw(providerTurnId, context);
    const settlement = mapped.terminal === 'canceled' ? 'canceled' : 'failed';
    return {
      ...mapped,
      nativeResponses: [...(mapped.nativeResponses ?? []), ...withdrawn.nativeResponses, ...queuedRequests.splice(0).map(codexUnsurfacedRequestResponse)],
      events: codexBeforeTerminal(mapped.events, codexTurnFlush(publication, { kind: 'turn', settlement }, context(), withdrawn.events)),
    };
  };
  /** Once no request is open, the next waiting request opens after the message that freed the turn. */
  const surfaceQueuedRequest = (
    mapped: CodexMappedMessage,
    providerTurnId: string,
    context: () => CodexRuntimeMappingContext,
  ): CodexMappedMessage => {
    while (queuedRequests.length > 0 && !client.holdsRequest(queuedRequests[0]!.id)) queuedRequests.shift();
    if (mapped.pendingRequest || queuedRequests.length === 0 || !canOpenRequest(providerTurnId)) return mapped;
    const next = mapMessage(queuedRequests.shift()!, providerTurnId, context);
    if (next.artifact) return { ...mapped, following: next };
    return {
      ...mapped,
      ...next,
      events: [...mapped.events, ...next.events],
      nativeResponses: [...(mapped.nativeResponses ?? []), ...(next.nativeResponses ?? [])],
    };
  };
  /**
   * A request still open when the turn ends, typically a subagent's, is withdrawn with its owner's identifiers,
   * with Codex's own cancel for it. Ingress wrote that cancel to each one Codex still held when the turn's end
   * arrived (the turn's end retires its own); these replies are written only to a request the ledger still
   * holds, so never twice.
   */
  const withdraw = (providerTurnId: string, context: () => CodexRuntimeMappingContext) => {
    const withdrawn = [...pendingRequests.entries()].filter(([key]) => providerRequestTurnIds.get(key) === providerTurnId);
    const events = withdrawn.map(([key, pending]) => createCodexRuntimeEvent(context(), pending.method, {}, {
      type: 'request.unavailable',
      ...(requestRefs.get(key) === undefined ? {} : { providerRefs: requestRefs.get(key)! }),
      payload: { requestId: pending.requestKey, reason: 'withdrawn' },
    }));
    for (const [key] of withdrawn) forget(key);
    return { events, nativeResponses: withdrawn.map(([, pending]) => ({ id: pending.providerResponseId, result: codexCanceledResponse(pending) })) };
  };
  return Object.freeze<CodexTurnRequests>({
    publication,
    resetItemTracking() {
      publication.reset(observations.itemTypes, observations.filePreviewEdits);
      failureCandidate = undefined;
    },
    mapMessageForTurn,
    startFromReceipt(started, providerTurnId, context) {
      startedProviderTurnId = providerTurnId;
      return { events: publication.accept(started.events, context()) };
    },
    withdrawOpenRequests: (providerTurnId, context) => withdraw(providerTurnId, context).events,
    findPendingRequest: (requestId) => [...pendingRequests.values()].find(
      (candidate) => candidate.requestKey === requestId,
    ),
    async deliverResponse(pending, resolution, waiters) {
      const key = pendingKey(pending);
      const payload = codexResponsePayloadForResolution(pending, resolution);
      const delivery = await client.respond(pending.providerResponseId, payload, { method: pending.method, waiters });
      if (delivery !== 'delivered') return delivery;
      // Codex resolving or withdrawing the request, or the session ending, removes it while the write was in flight.
      if (pendingRequests.get(key) !== pending) return 'retired';
      locallyResponded.set(key, pending.requestKey);
      forget(key);
      publication.answered(pending.requestKey, resolution);
      return 'delivered';
    },
  });
}
