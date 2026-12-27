// ------------------------------------------------------------------------------------------------
//                compactionMessages.ts - What a Codex compaction reads: its own turn and session traffic
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';

import { assertCodexErrorNotification, codexCanonicalError } from './failureMapping.js';
import { isCodexWarning } from './mapperWarnings.js';
import { codexTurnStatus } from './nativeTolerance.js';
import {
  codexJsonRpcIdKey,
  codexRecord,
  codexString,
  codexTurnId,
  isCodexAppServerNotification,
  isCodexAppServerRequest,
  isCodexAppServerResponse,
  type CodexAppServerInboundMessage,
  type CodexJsonObject,
} from './protocol.js';
import { CODEX_TOKEN_USAGE_METHOD } from './usage.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface CodexCompactionObservation {
  readonly turnId: string | null;
  readonly itemId: string | null;
  readonly itemStarted: boolean;
  readonly itemCompleted: boolean;
  readonly failureCandidate?: AgentError;
}

/**
 * `compaction`: a message of the compaction's own turn, checked exactly. `held`: a server request, its
 * resolution, a collaboration item, another thread's traffic or a response to none of the provider's
 * requests, which only a turn can report, so the next turn reads it.
 * `warning`: a warning Codex addresses to the session or to no thread (the connection), published and
 * never ending the compaction. `observed`: anything else; it only updates session state.
 */
export type CodexCompactionStep =
  | Readonly<{ kind: 'held' | 'observed' | 'warning' }>
  | Readonly<{
      kind: 'compaction';
      observation: CodexCompactionObservation;
      terminal?: 'completed' | 'failed' | 'canceled';
      error?: AgentError;
    }>;

const COLLABORATION_ITEM_TYPES = new Set(['collabAgentToolCall', 'subAgentActivity']);
/** Another thread's state the session counts as it arrives; the rest of that thread's traffic waits for a turn. */
const SUBAGENT_STATE_METHODS = new Set([CODEX_TOKEN_USAGE_METHOD, 'thread/settings/updated']);

function operationError(code: string, message: string) {
  return Object.freeze({ category: 'unknown' as const, code, message, recovery: { kind: 'unknown' as const } });
}

function requireExactThread(params: CodexJsonObject, threadId: string): void {
  if (codexString(params.threadId) !== threadId) {
    throw new Error('Codex compaction notification targeted a different thread.');
  }
}

// ------------------------------------------------------------------------------------------------
//                The Compaction Turn
// ------------------------------------------------------------------------------------------------

/** Returns undefined for a main-thread notification that does not belong to the compaction protocol. */
function compactionTurnStep(
  method: string,
  params: CodexJsonObject,
  threadId: string,
  current: CodexCompactionObservation,
): CodexCompactionStep | undefined {
  const compaction = (observation: CodexCompactionObservation, end: Partial<Pick<Extract<CodexCompactionStep, { kind: 'compaction' }>, 'terminal' | 'error'>> = {}) =>
    ({ kind: 'compaction' as const, observation, ...end });
  switch (method) {
    case 'account/rateLimits/updated':
    case 'remoteControl/status/changed':
      return compaction(current);
    case 'thread/status/changed':
      requireExactThread(params, threadId);
      return compaction(current);
    case CODEX_TOKEN_USAGE_METHOD:
      requireExactThread(params, threadId);
      if (current.turnId && codexTurnId(params) !== current.turnId) {
        throw new Error('Codex compaction token usage targeted a different turn.');
      }
      return compaction(current);
    case 'turn/started': {
      requireExactThread(params, threadId);
      const turnId = codexTurnId(params);
      if (!turnId || (current.turnId && current.turnId !== turnId)) {
        throw new Error('Codex compaction emitted an invalid turn start.');
      }
      return compaction({ ...current, turnId });
    }
    case 'item/started':
    case 'item/completed': {
      requireExactThread(params, threadId);
      const turnId = codexTurnId(params);
      const itemId = codexString(codexRecord(params.item).id);
      if (!turnId || !itemId || (current.turnId && current.turnId !== turnId) || (current.itemId && current.itemId !== itemId)) {
        throw new Error('Codex compaction emitted an invalid item lifecycle.');
      }
      return compaction({
        ...current,
        turnId,
        itemId,
        itemStarted: current.itemStarted || method === 'item/started',
        itemCompleted: current.itemCompleted || method === 'item/completed',
      });
    }
    case 'turn/completed': {
      requireExactThread(params, threadId);
      const turn = codexRecord(params.turn);
      const turnId = codexString(turn.id);
      if (!turnId || turnId !== current.turnId) {
        throw new Error('Codex compaction completed without its exact turn correlation.');
      }
      // A status this provider does not know ends the compaction as failed, never as success.
      const status = codexTurnStatus(turn.status);
      const hasError = turn.error !== undefined && turn.error !== null;
      if (status === 'completed' && !hasError) {
        if (!current.itemStarted || !current.itemCompleted) {
          throw new Error('Codex compaction completed without its exact item lifecycle.');
        }
        return compaction(current, { terminal: 'completed' });
      }
      if (status === 'canceled') return compaction(current, {
        terminal: 'canceled',
        ...(hasError ? { error: codexCanonicalError(turn.error) } : {}),
      });
      return compaction(current, {
        terminal: 'failed',
        error: hasError
          ? codexCanonicalError(turn.error)
          : current.failureCandidate ?? operationError('codex_context_compaction_failed', 'Codex could not compact the session context.'),
      });
    }
    case 'error': {
      assertCodexErrorNotification(params, threadId, current.turnId ?? undefined);
      const error = codexCanonicalError(params.error);
      const { failureCandidate: _previous, ...observation } = current;
      return compaction({
        ...observation,
        turnId: codexString(params.turnId)!,
        ...(params.willRetry ? {} : { failureCandidate: error }),
      });
    }
    default:
      return undefined;
  }
}

/**
 * Subagents keep running while the session compacts, and Codex keeps sending other notifications: they
 * are routed instead of failing the compaction. Only the compaction turn's own messages are exact.
 */
export function codexCompactionStep(
  message: CodexAppServerInboundMessage,
  threadId: string,
  current: CodexCompactionObservation | null,
): CodexCompactionStep {
  if (isCodexAppServerRequest(message) || isCodexAppServerResponse(message)) return { kind: 'held' };
  // Frames queued before dispatch cannot belong to this compaction. Observe thread
  // membership and cumulative usage in order, but never replay totals on the next turn.
  if (current === null) return { kind: message.method === CODEX_TOKEN_USAGE_METHOD ? 'observed' : 'held' };
  const params = codexRecord(message.params);
  const isItem = message.method === 'item/started' || message.method === 'item/completed';
  const itemType = codexString(codexRecord(params.item).type);
  if (message.method === 'serverRequest/resolved' || (isItem && COLLABORATION_ITEM_TYPES.has(itemType ?? ''))) {
    return { kind: 'held' };
  }
  const messageThreadId = codexString(params.threadId);
  if (messageThreadId !== undefined && messageThreadId !== threadId) {
    const state = SUBAGENT_STATE_METHODS.has(message.method)
      || (message.method === 'thread/status/changed' && !isCodexWarning(message.method, params));
    return { kind: state ? 'observed' : 'held' };
  }
  if (isItem && itemType !== 'contextCompaction') return { kind: 'observed' };
  if (isCodexWarning(message.method, params)) return { kind: 'warning' };
  return compactionTurnStep(message.method, params, threadId, current) ?? { kind: 'observed' };
}

// ------------------------------------------------------------------------------------------------
//                Held For The Next Turn
// ------------------------------------------------------------------------------------------------

/**
 * Keeps held messages in order; a request Codex resolves meanwhile leaves with its resolution. Subagents
 * keep streaming while the session compacts.
 */
export function createCodexCompactionHold() {
  let held: CodexAppServerInboundMessage[] = [];
  return Object.freeze({
    hold(message: CodexAppServerInboundMessage): void {
      const resolvedKey = isCodexAppServerNotification(message) && message.method === 'serverRequest/resolved'
        ? codexJsonRpcIdKey(codexRecord(message.params).requestId) : undefined;
      const request = resolvedKey === undefined ? -1
        : held.findIndex((candidate) => isCodexAppServerRequest(candidate) && codexJsonRpcIdKey(candidate.id) === resolvedKey);
      if (request >= 0) {
        held.splice(request, 1);
        return;
      }
      held.push(message);
    },
    take: (): readonly CodexAppServerInboundMessage[] => {
      const taken = held;
      held = [];
      return taken;
    },
  });
}
