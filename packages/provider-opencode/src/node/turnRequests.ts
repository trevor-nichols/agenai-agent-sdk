// ------------------------------------------------------------------------------------------------
//                turnRequests.ts - One open OpenCode request at a time, ordered waiting, and native answers
// ------------------------------------------------------------------------------------------------

import type { AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeCollaborationGraph } from './collaboration.js';
import { createOpenCodeDisplay } from './displayText.js';
import { openCodeAskingScope, type OpenCodeMappedEvent } from './events/mapper.js';
import { openCodeToolKey } from './events/toolEvidence.js';
import { completeOpenCodeTools, ensureOpenCodeTool, type OpenCodeToolMappingInput } from './events/tools.js';
import { openCodeLocalId, openCodeSessionScope } from './events/types.js';
import type { OpenCodeWriteOwner } from './joinedCalls.js';
import type { OpenCodeMaterialization } from './materializationRuntime.js';
import type { OpenCodeNativeCallback } from './nativeCallbacks.js';
import { openCodeProviderText, type OpenCodeRawText } from './raw.js';
import { openCodeRefusal } from './requestLedger.js';
import { openCodeRequestOpened, openCodeRequestWithdrawn, publishOpenCodeRequestOutput } from './requestIdentity.js';
import type { OpenCodeReplyReceipt } from './requests/delivery.js';
import type { OpenCodeRequestChange } from './requests/displayMark.js';
import { openCodePermissionRequest } from './requests/permissions.js';
import { openCodeQuestionRequest } from './requests/questions.js';
import {
  openCodeCanonicalRequestId,
  openCodeTurnResumedOutputs,
  type OpenCodePendingRequest,
  type OpenCodeRequestReply,
} from './requests/types.js';
import type { OpenCodeTurnPublication } from './turnPublication.js';

interface Waiting {
  readonly pending: OpenCodePendingRequest;
  readonly ask: OpenCodeNativeCallback;
}

export interface OpenCodeActiveRequest {
  readonly pending: OpenCodePendingRequest;
  readonly answer: (resolution: AgentRequestResolution) => OpenCodeRequestReply;
  readonly toolKey?: string;
}

/**
 * OpenCode requests wait for the application in native arrival order. Only teardown may answer a pending request
 * for the application. OpenCode's own settlement withdraws a request without another answer.
 */
export function createOpenCodeTurnRequests(input: {
  readonly materialization: OpenCodeMaterialization;
  readonly graph: OpenCodeCollaborationGraph;
  readonly mapping: () => OpenCodeToolMappingInput;
  readonly publication: OpenCodeTurnPublication;
}) {
  const waiting: Waiting[] = [];
  const replies = new Set<Promise<unknown>>();
  /**
   * Subjects made for requests whose tool the turn had not seen, each in the scope of `owner` (the asking subagent, or the
   * bound session for any other session); one OpenCode named lives until that call ends.
   */
  const subjects = new Map<string, Readonly<{ sessionId: string; owner: string; named: boolean }>>();
  const scopeOf = (sessionId: string) => openCodeAskingScope(input.mapping(), input.graph, sessionId);
  let active: OpenCodeActiveRequest | undefined;
  let refusalOwner: OpenCodeWriteOwner | undefined;

  const closeSubjects = (keys: readonly string[], status: 'completed' | 'failed' | 'canceled') => {
    const owners = new Map<string, string[]>();
    for (const key of keys) {
      const owner = subjects.get(key)?.owner;
      subjects.delete(key);
      if (owner !== undefined) owners.set(owner, [...owners.get(owner) ?? [], key]);
    }
    const mapping = input.mapping();
    return [...owners].flatMap(([owner, owned]) => completeOpenCodeTools({ ...openCodeSessionScope(mapping, owner), status, keys: owned }));
  };

  const refuse = (pending: OpenCodePendingRequest, owner: OpenCodeWriteOwner) => {
    if (pending.status === 'answered' || pending.status === 'withdrawn' || pending.status === 'refused') return;
    pending.status = 'refused';
    const reply = input.materialization.reply(pending, openCodeRefusal(pending), undefined, owner)
      .catch(() => undefined);
    replies.add(reply);
    void reply.finally(() => replies.delete(reply));
  };

  function pendingFor(ask: OpenCodeNativeCallback): OpenCodePendingRequest {
    const mapping = input.mapping();
    const tool = ask.ask;
    return {
      kind: ask.kind,
      nativeId: ask.ask.nativeId,
      sessionId: ask.ask.sessionId,
      ...(tool.toolCallId ? { toolCallId: tool.toolCallId } : {}),
      ...(tool.toolMessageId ? { toolMessageId: tool.toolMessageId } : {}),
      canonicalRequestId: openCodeCanonicalRequestId(mapping.context, ask.ask.nativeId),
      status: 'waiting',
      resolutionEmitted: false,
    };
  }

  /** Subject evidence, a display mark when needed, then the request as one publication batch. */
  function open({ pending, ask }: Waiting): readonly AgentProviderOutput[] {
    const mapping = scopeOf(pending.sessionId);
    const subagent = input.graph.isSubagent(pending.sessionId);
    const callId = pending.toolCallId ?? `request:${pending.nativeId}`;
    const realKey = openCodeToolKey(pending.sessionId, callId);
    const existing = mapping.state.tools.has(realKey);
    const fallbackId = openCodeLocalId('request-subject-fallback', pending.nativeId);
    const fallbackKey = openCodeToolKey(pending.sessionId, fallbackId);
    const originalDisplay = mapping.context.display;

    const prepare = (fallback: boolean) => {
      const display = fallback ? createOpenCodeDisplay(originalDisplay.credentials) : originalDisplay;
      const context = { ...mapping.context, display };
      const tool = (id: string, name: OpenCodeRawText) => ensureOpenCodeTool({
        ...mapping, context, sessionId: pending.sessionId, callId: id, messageId: pending.toolMessageId ?? pending.nativeId,
        name, synthetic: !mapping.state.tools.has(openCodeToolKey(pending.sessionId, id)),
        ...(!fallback && ask.kind === 'permission' ? { requestId: pending.nativeId } : {}),
      });
      const name = ask.kind === 'question' ? openCodeProviderText('question') : typeof ask.ask.action === 'string' ? ask.ask.action : openCodeProviderText('');
      const original = fallback ? undefined : tool(callId, name);
      const subject = original && !original.tool.terminal ? original : tool(fallbackId, fallback ? openCodeProviderText('') : name);
      const common = { requestId: pending.canonicalRequestId, subagent, display };
      const built = ask.kind === 'permission'
        ? openCodePermissionRequest({ ...common, tool: subject.tool, ask: ask.ask, fallback })
        : openCodeQuestionRequest({ ...common, ask: ask.ask, fallback });
      const changes: OpenCodeRequestChange[] = [...built.changes, ...subject.changes];
      if (subject !== original) changes.push({ part: 'subject', change: 'unreadable' });
      if (fallback) changes.push({ part: 'request', change: 'unreadable' });
      const outputs = [...subject.outputs, ...openCodeRequestOpened({
        context, occurredAt: mapping.occurredAt, pending, request: built.request, changes,
        message: ask.kind === 'permission' ? 'OpenCode is waiting for permission.' : 'OpenCode is waiting for an answer.',
        toolCallId: callId,
      })];
      const staged = input.publication.stage(outputs, (output) => publishOpenCodeRequestOutput(display, output));
      if (!existing || subject !== original) {
        subjects.set(subject.tool.key, { sessionId: pending.sessionId, owner: mapping.context.nativeSessionId,
          named: subject === original && pending.toolCallId !== undefined });
      }
      pending.status = 'open';
      active = { pending, answer: built.answer, toolKey: subject.tool.key };
      return staged.commit();
    };
    try {
      return prepare(false);
    } catch {
      if (!existing) mapping.state.tools.delete(realKey);
      mapping.state.tools.delete(fallbackKey);
      return prepare(true);
    }
  }

  function closeActive(withdrawn: boolean): readonly AgentProviderOutput[] {
    if (!active) return [];
    const { pending, toolKey } = active;
    active = undefined;
    const mapping = input.mapping();
    const outputs: AgentProviderOutput[] = [];
    if (withdrawn && !pending.resolutionEmitted) {
      pending.status = 'withdrawn';
      outputs.push(...openCodeRequestWithdrawn(mapping.context, mapping.occurredAt, pending));
    }
    if (toolKey !== undefined && subjects.get(toolKey)?.named === false) {
      outputs.push(...closeSubjects([toolKey], pending.status === 'answered' ? 'completed' : 'canceled'));
    }
    outputs.push(...openCodeTurnResumedOutputs(mapping.context, mapping.occurredAt));
    return input.publication.stage(outputs, (output) => publishOpenCodeRequestOutput(mapping.context.display, output)).commit();
  }

  async function refuseAll(owner: OpenCodeWriteOwner): Promise<void> {
    if (refusalOwner === undefined) refusalOwner = owner;
    if (active && active.pending.status === 'open') refuse(active.pending, refusalOwner);
    for (const entry of waiting.splice(0)) refuse(entry.pending, refusalOwner);
    await Promise.all([...replies]);
  }

  function openNext(): readonly AgentProviderOutput[] {
    if (active || refusalOwner !== undefined) return [];
    const next = waiting.shift();
    return next ? open(next) : [];
  }

  return Object.freeze({
    /** The request the application may answer now, until it is closed for the application. */
    active: () => active,
    /** Every callback the router passes on opens or waits, unless teardown has started. */
    ask(ask: OpenCodeNativeCallback): readonly AgentProviderOutput[] {
      const pending = pendingFor(ask);
      if (refusalOwner !== undefined) {
        refuse(pending, refusalOwner);
        return [];
      }
      if (active) {
        waiting.push({ pending, ask });
        return [];
      }
      return open({ pending, ask });
    },
    /** OpenCode settled or dropped requests itself; they close for the application before the event's own items. */
    withdraw(mapped: OpenCodeMappedEvent): readonly AgentProviderOutput[] {
      const ended = (pending: OpenCodePendingRequest) => pending.nativeId === mapped.settled
        || (mapped.sessionStopped !== undefined && pending.sessionId === mapped.sessionStopped.sessionId)
        || (mapped.toolEnded !== undefined && mapped.toolEnded.status !== 'open' && pending.toolCallId !== undefined
          && openCodeToolKey(pending.sessionId, pending.toolCallId) === mapped.toolEnded.key);
      for (let index = waiting.length - 1; index >= 0; index -= 1) {
        if (ended(waiting[index]!.pending)) waiting.splice(index, 1)[0]!.pending.status = 'withdrawn';
      }
      if (!active || !ended(active.pending) || active.pending.status === 'answered') return [];
      if (active.pending.status === 'answering') {
        active.pending.endedWhileAnswering = true;
        return [];
      }
      return closeActive(true);
    },
    /** After the event's items: subjects whose call or session OpenCode ended close, and the next waiting request opens. */
    observe(mapped: OpenCodeMappedEvent): readonly AgentProviderOutput[] {
      const { toolEnded, sessionStopped } = mapped;
      // The application's answer in flight or delivered settles its own subject, whichever OpenCode reported first.
      const answered = active && (active.pending.status === 'answering' || active.pending.status === 'answered') ? active.toolKey : undefined;
      const stopped = sessionStopped ? [...subjects].filter(([key, subject]) => subject.sessionId === sessionStopped.sessionId && key !== answered)
        .map(([key]) => key) : [];
      return [
        ...input.publication.publish([
          ...(toolEnded && toolEnded.status !== 'open' && subjects.has(toolEnded.key) ? closeSubjects([toolEnded.key], toolEnded.status) : []),
          ...(sessionStopped ? closeSubjects(stopped, sessionStopped.status) : []),
        ]),
        ...openNext(),
      ];
    },
    /** OpenCode answered the application's reply: delivered closes the request; otherwise OpenCode's own end does, or its "not found". */
    received(pending: OpenCodePendingRequest, receipt: OpenCodeReplyReceipt): readonly AgentProviderOutput[] {
      if (active?.pending !== pending) return [];
      if (receipt.kind === 'delivered') return [...closeActive(false), ...openNext()];
      const gone = pending.endedWhileAnswering || !input.materialization.router.ledger.holds(pending.nativeId)
        || (receipt.kind === 'refused' && receipt.requestState === 'unavailable');
      return gone ? [...closeActive(true), ...openNext()] : [];
    },
    /** Every request still open or waiting gets OpenCode's refusal, delivered before this settles; later ones get it at once. */
    refuseAll,
    /** The turn ends: as `refuseAll`, and a request the application was shown and never answered is withdrawn for it. */
    async end(owner: OpenCodeWriteOwner): Promise<readonly AgentProviderOutput[]> {
      await refuseAll(owner);
      const shown = active?.pending;
      // The application's answer in flight closes the request as its receipt would, whichever OpenCode reported first.
      await shown?.answering;
      if (shown && active?.pending === shown && shown.status === 'answered') return closeActive(false);
      active = undefined;
      if (!shown || shown.resolutionEmitted || shown.status === 'answering' || shown.status === 'answered') return [];
      const mapping = input.mapping();
      return input.publication.stage(openCodeRequestWithdrawn(mapping.context, mapping.occurredAt, shown),
        (output) => publishOpenCodeRequestOutput(mapping.context.display, output)).commit();
    },
  });
}

export type OpenCodeTurnRequests = ReturnType<typeof createOpenCodeTurnRequests>;
