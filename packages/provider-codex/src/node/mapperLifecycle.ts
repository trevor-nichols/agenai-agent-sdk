// ------------------------------------------------------------------------------------------------
//                mapperLifecycle.ts - Codex thread and turn lifecycle mapping - Dependencies: event
// ------------------------------------------------------------------------------------------------

import { parseAgentProviderHistoryAnchor } from '@agen-ai/agent-protocol';

import { codexCanonicalError } from './failureMapping.js';
import {
  codexProviderRefs,
  codexProviderThreadId,
  createCodexRuntimeEvent,
} from "./mapperEvent.js";
import type {
  CodexMappedMessage,
  CodexRuntimeMappingContext,
  CodexRuntimeMappingHints,
} from "./mapperTypes.js";
import { codexTurnStatus } from './nativeTolerance.js';
import type { CodexJsonObject, CodexJsonValue } from "./protocol.js";
import { codexRecord, codexString } from "./protocol.js";

// ------------------------------------------------------------------------------------------------
//                Lifecycle Normalization
// ------------------------------------------------------------------------------------------------

function completedTurn(
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints,
): CodexMappedMessage {
  const turn = codexRecord(params.turn);
  const status = codexTurnStatus(turn.status);
  const refs = codexProviderRefs(params);
  const threadId = codexProviderThreadId(params);
  const turnId = codexString(turn.id);
  if (threadId !== context.providerThreadId || !turnId
    || (hints.providerTurnId !== undefined && turnId !== hints.providerTurnId)) {
    throw new Error('Codex completed turn correlation drift was observed.');
  }
  const error = turn.error == null ? undefined : codexCanonicalError(turn.error);
  if (status === 'canceled') {
    return {
      terminal: "canceled",
      events: [
        ...(error === undefined ? [] : [createCodexRuntimeEvent(context, "turn/completed", params, {
          type: "runtime.error",
          providerRefs: refs,
          payload: { error },
        })]),
        createCodexRuntimeEvent(context, "turn/completed", params, {
          type: "turn.completed",
          providerRefs: refs,
          payload: {
            structuredOutput: hints.structuredOutput ?? { kind: 'not_requested' },
            outcome: "canceled",
            reason: "Codex turn was interrupted.",
          },
        }),
      ],
    };
  }
  if (status !== 'completed' || error !== undefined) {
    return {
      terminal: "failed",
      events: [
        createCodexRuntimeEvent(context, "turn/completed", params, {
          type: "turn.completed",
          providerRefs: refs,
          payload: {
            structuredOutput: hints.structuredOutput ?? { kind: 'not_requested' },
            outcome: "failed",
            error: error ?? (hints.failureCandidate?.providerThreadId === threadId
              && hints.failureCandidate.providerTurnId === turnId
              ? hints.failureCandidate.error
              : codexCanonicalError(undefined)),
          },
        }),
      ],
    };
  }

  return {
    terminal: "completed",
    events: [
      createCodexRuntimeEvent(context, "turn/completed", params, {
        type: "turn.completed",
        providerRefs: {
          ...refs,
          ...(refs?.turnId === turnId ? { historyAnchor: parseAgentProviderHistoryAnchor(turnId) } : {}),
        },
        payload: {
          structuredOutput: hints.structuredOutput ?? { kind: 'not_requested' },
          outcome: "completed",
        },
      }),
    ],
  };
}

// ------------------------------------------------------------------------------------------------
//                Public Lifecycle Mapper
// ------------------------------------------------------------------------------------------------

export function mapCodexLifecycleNotification(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints,
): CodexMappedMessage | null {
  switch (method) {
    case "thread/started": {
      const threadId = codexProviderThreadId(params);
      if (threadId !== undefined) hints.observations?.collaboration.name(threadId, codexRecord(params.thread).agentNickname);
      return {
        events: [],
      };
    }
    case "thread/settings/updated":
    case "thread/closed":
      return { events: [] };
    case "turn/started":
      return {
        events: [
          createCodexRuntimeEvent(context, method, params, {
            type: "turn.started",
            providerRefs: codexProviderRefs(params),
            payload: {},
          }),
        ],
      };
    case "turn/completed":
      return completedTurn(params, context, hints);
    default:
      return null;
  }
}

/**
 * Codex's receipt for `turn/start` carries the turn it started, the same `Turn` its `turn/started` carries
 * (protocol `v2/turn.rs:312-314,594-597`): a turn that leaves before that notification starts from it.
 */
export function codexTurnStartedByReceipt(threadId: string, receipt: CodexJsonValue, context: CodexRuntimeMappingContext): CodexMappedMessage {
  const params = { threadId, turn: codexRecord(codexRecord(receipt).turn) };
  return {
    events: [createCodexRuntimeEvent(context, "turn/start", params, { type: "turn.started", providerRefs: codexProviderRefs(params), payload: {} })],
  };
}
