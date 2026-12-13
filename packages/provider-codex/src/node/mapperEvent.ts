// ------------------------------------------------------------------------------------------------
//                mapperEvent.ts - Canonical Codex event construction - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type { AgentProviderRefs } from '@agen-ai/agent-protocol';

import {
  createProviderRuntimeEvent,
  type ProviderMappedProviderObservation,
  type ProviderRuntimeEventInput,
} from '@agen-ai/provider-kit';
import {
  createProviderLocalEventId,
  createProviderRefs,
} from '@agen-ai/provider-kit/node';
import { codexNativeReference } from './nativeReference.js';
import { markCodexEvidenceIdentities, markCodexRequestContextIds } from './nativeEvidenceIds.js';
import { sanitizeCodexSourcePayload, type CodexItemEvidence } from './mapperPayloads.js';
import { CODEX_RAW_DISPLAY, withCodexDisplay } from './displayText.js';
import { markCodexProjectedTextTree } from './credentialBoundary.js';
import { trackCodexCollaborationPublication } from './collaborationPublication.js';
import type { CodexJsonObject } from './protocol.js';
import {
  codexIdString,
  codexRecord,
  codexString,
  codexTurnId,
} from './protocol.js';
import type { CodexRuntimeMappingContext } from './mapperTypes.js';

// ------------------------------------------------------------------------------------------------
//                Provider Correlation
// ------------------------------------------------------------------------------------------------

export function codexLocalId(kind: string, providerIdentity: string): string {
  return createProviderLocalEventId('codex', kind, providerIdentity);
}

export function codexProviderRefs(
  params: CodexJsonObject,
  overrides: Partial<{
    conversationId: string;
    turnId: string;
    itemId: string;
    requestId: string;
    historyAnchor: string;
  }> = {},
): AgentProviderRefs | undefined {
  const item = codexRecord(params.item);
  return createProviderRefs({
    conversationId: codexNativeReference(overrides.conversationId ?? params.threadId),
    turnId: codexNativeReference(overrides.turnId ?? codexTurnId(params)),
    itemId: codexNativeReference(overrides.itemId ?? item.id ?? params.itemId),
    requestId: codexNativeReference(overrides.requestId ?? params.requestId),
    historyAnchor: codexNativeReference(overrides.historyAnchor),
  });
}

/** A later piece of a native item its turn already ended: an item of its own, whose references still cite Codex's. */
export interface CodexItemPiece {
  readonly thread: string | undefined;
  readonly item: string;
  readonly occurrence: number;
}

let currentPiece: CodexItemPiece | undefined;

/** Maps within `map` with Codex's item `piece` published as its own item. */
export function withCodexItemPiece<T>(piece: CodexItemPiece | undefined, map: () => T): T {
  const previous = currentPiece;
  currentPiece = piece;
  try {
    return map();
  } finally {
    currentPiece = previous;
  }
}

export function codexItemId(params: CodexJsonObject, fallback: string): string {
  const providerItemId =
    codexIdString(codexRecord(params.item).id ?? params.itemId) ??
    fallback;
  const thread = codexProviderThreadId(params);
  const piece = currentPiece?.item === providerItemId && currentPiece.thread === thread ? currentPiece.occurrence : 0;
  return codexLocalId('item', JSON.stringify(piece === 0 ? [thread, providerItemId] : [thread, providerItemId, piece]));
}

export function codexRequestId(
  method: string,
  params: CodexJsonObject,
): string {
  const providerThreadId = codexProviderThreadId(params);
  const providerTurnId = codexTurnId(params);
  const providerItemId = codexIdString(codexRecord(params.item).id ?? params.itemId);
  if (!providerThreadId)
    throw new Error(
      'Codex app-server request is missing its provider thread id.',
    );
  if (!providerTurnId)
    throw new Error(
      'Codex app-server request is missing its provider turn id.',
    );
  if (!providerItemId)
    throw new Error(
      'Codex app-server request is missing its provider item id.',
    );

  const providerApprovalId = codexIdString(params.approvalId);
  return codexLocalId(
    'request',
    [
      method,
      providerThreadId,
      providerTurnId,
      providerItemId,
      providerApprovalId ?? '',
    ].join('\u0000'),
  );
}

// ------------------------------------------------------------------------------------------------
//                Canonical Construction
// ------------------------------------------------------------------------------------------------

type CodexEventInput = ProviderRuntimeEventInput;

export function createCodexRuntimeEvent(
  context: CodexRuntimeMappingContext,
  method: string,
  params: CodexJsonObject,
  input: CodexEventInput,
  providerRequestContext?: unknown,
  itemEvidence?: CodexItemEvidence,
): ProviderMappedProviderObservation {
  const projection = {
    itemType: itemEvidence?.type,
    flattenedItem: input.type === 'content.delta' && (method === 'item/started' || method === 'item/completed'),
  };
  const output = createProviderRuntimeEvent({
    context,
    occurredAt: context.occurredAt,
    event: input,
    source: {
      method,
      payload: withCodexDisplay(context.display ?? CODEX_RAW_DISPLAY, () => sanitizeCodexSourcePayload(method, params, (item) => ({
        thread: codexProviderThreadId(params) ?? context.providerThreadId,
        item: codexItemId({ threadId: params.threadId, item }, ''),
      }), itemEvidence, input.type === 'progress.updated' ? { message: codexString(codexRecord(input.payload).message) } : undefined, projection)),
    },
    providerRequestContext,
  });
  if (output.event.type === 'collaboration.updated') {
    trackCodexCollaborationPublication(output.event.payload.node, codexRecord(input.payload).node);
  }
  const values = context.display?.credentials?.values();
  if (!values) return output;
  // Schema validation adds its own issue paths after the decoded value was guarded.
  markCodexProjectedTextTree(output.event.payload, values, output.event.type === 'turn.completed' ? 'structuredOutput' : undefined);
  markCodexProjectedTextTree(output.evidence?.data, values);
  markCodexEvidenceIdentities(method, output.evidence?.data, projection);
  if (method === 'item/tool/requestUserInput') {
    const requestContext = output.requestContext?.data;
    markCodexRequestContextIds(requestContext);
    const tuples = codexRecord(requestContext);
    markCodexProjectedTextTree(tuples.questionFields, values);
    markCodexProjectedTextTree(tuples.fieldResponseIds, values);
  }
  return output;
}

export function codexProviderThreadId(
  params: CodexJsonObject,
): string | undefined {
  return codexIdString(params.threadId ?? codexRecord(params.thread).id);
}
