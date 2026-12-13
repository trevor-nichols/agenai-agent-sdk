// ------------------------------------------------------------------------------------------------
//                mapperSubagent.ts - A Codex subagent thread's traffic within the turn reading it - Dependencies: mapper modules
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH, parseAgentArtifactId, parseAgentItemId, type AgentItemSnapshot } from '@agen-ai/agent-protocol';
import { AGENT_ARTIFACT_CANDIDATE_MAX_BYTES, chunkAgentCanonicalText, createAgentArtifactOutput } from '@agen-ai/agent-runtime';

import { codexPublishedWhole, type CodexTextFragment } from './displayText.js';
import { codexRetryDeltaEvents, mapCodexDeltaNotification } from './mapperDeltas.js';
import { mapCodexDiagnosticNotification } from './mapperDiagnostics.js';
import { codexLocalId, codexProviderRefs, createCodexRuntimeEvent } from './mapperEvent.js';
import { mapCodexItemNotification } from './mapperItems.js';
import { mapCodexLifecycleNotification } from './mapperLifecycle.js';
import { safeCodexText } from './mapperPayloads.js';
import type { CodexMappedMessage, CodexRuntimeMappingContext, CodexRuntimeMappingHints } from './mapperTypes.js';
import { mapCodexUpdateNotification } from './mapperUpdates.js';
import { codexTurnStatus } from './nativeTolerance.js';
import { retainCodexCollaborationProgress } from './collaboration.js';
import { codexRecord, codexString, codexTurnId, type CodexJsonObject } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Subagent Turn Boundaries
// ------------------------------------------------------------------------------------------------

/** The subagent's held text ends with its turn; the items it left open settle with the turn's own outcome. */
function subagentTurnCompleted(params: CodexJsonObject, context: CodexRuntimeMappingContext, hints: CodexRuntimeMappingHints): CodexMappedMessage {
  const turn = codexRecord(params.turn);
  const refs = codexProviderRefs(params);
  const threadId = codexString(params.threadId);
  const turnId = codexTurnId(params);
  if (!threadId || !turnId) return { events: [] };
  const status = codexTurnStatus(turn.status);
  const nativeError = turn.error == null ? undefined : codexRecord(turn.error);
  const outcome = status === 'canceled' ? 'canceled' : status === 'completed' && nativeError === undefined ? 'completed' : 'failed';
  const message = retainCodexCollaborationProgress(nativeError?.message);
  const node = hints.observations?.collaboration.finishTurn(threadId, turnId, context.occurredAt, outcome, message);
  return {
    events: node === undefined ? [] : [createCodexRuntimeEvent(context, 'turn/completed', params, {
      type: 'collaboration.updated', providerRefs: refs, payload: { node },
    })],
    subagentTurnEnd: {
      providerThreadId: threadId,
      providerTurnId: turnId,
      settlement: outcome === 'canceled' ? 'canceled' : 'failed',
    },
  };
}

/** Preserve each native plan string's ending while adding the presentation's bullets and newlines. */
function childPlanText(params: CodexJsonObject): CodexTextFragment[] {
  const explanation = codexString(params.explanation);
  const text: CodexTextFragment[] = explanation === undefined ? [] : [explanation];
  for (const entry of Array.isArray(params.plan) ? params.plan : []) {
    const step = codexRecord(entry);
    if (typeof step.step !== 'string') continue;
    const marker = step.status === 'completed' ? 'x' : step.status === 'inProgress' ? '~' : ' ';
    text.push({ literal: `${text.length === 0 ? '' : '\n'}- [${marker}] ` }, step.step);
  }
  return text;
}

/** Each aggregate is a complete observation of a child and never writes the parent's plan or diff. */
function subagentAggregate(method: string, params: CodexJsonObject, context: CodexRuntimeMappingContext, hints: CodexRuntimeMappingHints): CodexMappedMessage {
  const plan = method === 'turn/plan/updated';
  const refs = codexProviderRefs(params);
  const identity = JSON.stringify([refs?.conversationId, refs?.turnId, method, hints.observations?.nextChildAggregate?.() ?? 0]);
  const id = parseAgentItemId(codexLocalId('item', identity));
  const diff = codexString(params.diff);
  const streamKind = plan ? 'plan_text' : 'file_change_output';
  const shown = codexPublishedWhole(plan ? childPlanText(params) : diff ?? '', streamKind);
  if (!plan && diff !== undefined && Buffer.byteLength(shown) <= AGENT_ARTIFACT_CANDIDATE_MAX_BYTES) {
    const artifact = createAgentArtifactOutput({
      descriptor: { artifactId: parseAgentArtifactId(codexLocalId('child-diff', identity)), kind: 'diff',
        displayName: 'Codex subagent diff', mediaType: 'text/x-diff; charset=utf-8' },
      source: { kind: 'bytes', bytes: Buffer.from(shown) }, delivery: 'required_before_reference',
    });
    return { artifact, events: [createCodexRuntimeEvent(context, method, params, {
      type: 'artifact.referenced', providerRefs: refs, payload: { artifact: artifact.candidate.descriptor },
    })] };
  }
  const snapshot: AgentItemSnapshot = { itemId: id, itemKind: plan ? 'plan' : 'file_change', status: 'in_progress' };
  return { events: [
    createCodexRuntimeEvent(context, method, params, { type: 'item.started', providerRefs: refs, payload: snapshot }),
    ...chunkAgentCanonicalText(shown).map((delta) => createCodexRuntimeEvent(context, method, {}, {
      type: 'content.delta', providerRefs: refs, payload: { itemId: id, streamKind, delta },
    })),
    createCodexRuntimeEvent(context, method, {}, { type: 'item.completed', providerRefs: refs, payload: { ...snapshot, status: 'completed' } }),
  ] };
}

/** A subagent's error is its own: the parent's turn keeps its native outcome. */
function subagentError(params: CodexJsonObject, context: CodexRuntimeMappingContext): CodexMappedMessage {
  const retrying = params.willRetry === true;
  return {
    events: [...(retrying ? codexRetryDeltaEvents(params, context) : []), createCodexRuntimeEvent(context, 'error', params, {
      type: 'runtime.warning',
      providerRefs: codexProviderRefs(params),
      payload: {
        code: retrying ? 'codex_subagent_retrying' : 'codex_subagent_error',
        message: safeCodexText(codexRecord(params.error).message, AGENT_PROTOCOL_TEXT_MAX_LENGTH, 'warning_message')
          ?? 'A Codex subagent reported an error.',
        context: { operation: 'error', component: 'codex_app_server' },
      },
    })],
  };
}

// ------------------------------------------------------------------------------------------------
//                Public Subagent Mapper
// ------------------------------------------------------------------------------------------------

/**
 * A subagent's items, text, progress and warnings publish in the turn reading them, each carrying the
 * subagent's own thread, turn and item ids; its usage is counted where Codex reports it, never as the parent's.
 */
export function mapCodexSubagentNotification(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints,
): CodexMappedMessage {
  if (method === 'turn/started') {
    const refs = codexProviderRefs(params);
    const threadId = codexString(params.threadId);
    const turnId = codexTurnId(params);
    const node = threadId && turnId
      ? hints.observations?.collaboration.startTurn(threadId, turnId, context.occurredAt)
      : undefined;
    return { events: node === undefined ? [] : [createCodexRuntimeEvent(context, method, params, {
      type: 'collaboration.updated', providerRefs: refs, payload: { node },
    })] };
  }
  if (method === 'turn/completed') return subagentTurnCompleted(params, context, hints);
  if (method === 'error') return subagentError(params, context);
  if (method === 'turn/plan/updated' || method === 'turn/diff/updated') return subagentAggregate(method, params, context, hints);
  return mapCodexLifecycleNotification(method, params, context, hints)
    ?? mapCodexItemNotification(method, params, context, hints)
    ?? mapCodexDeltaNotification(method, params, context, hints)
    ?? mapCodexUpdateNotification(method, params, context, hints)
    ?? mapCodexDiagnosticNotification(method, params, context, hints);
}
