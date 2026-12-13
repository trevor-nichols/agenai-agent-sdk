// ------------------------------------------------------------------------------------------------
//                mapperDeltas.ts - Codex streaming delta mapping - Dependencies: event, payloads
// ------------------------------------------------------------------------------------------------

import type { AgentContentStreamKind } from '@agen-ai/agent-protocol';
import type { ProviderMappedProviderObservation } from '@agen-ai/provider-kit';

import {
  CODEX_RAW_DISPLAY,
  codexEndedStreams,
  codexGuardedHoldChunks,
  codexQueueFinalText,
  codexRestartNativeValues,
  codexProveTextCopies,
  codexTextExtension,
  withCodexDisplay,
  withCodexPromptEdits,
  type CodexHeldText,
  type CodexTextHold,
} from './displayText.js';
import { CodexItemMappingError, fileChangeDetails } from './mapperItemDetails.js';
import { codexItemId, codexProviderRefs, createCodexRuntimeEvent } from './mapperEvent.js';
import { codexContentDeltas } from './mapperPayloads.js';
import type { CodexMappedMessage, CodexRuntimeMappingContext, CodexRuntimeMappingHints } from './mapperTypes.js';
import type { CodexJsonObject } from './protocol.js';
import { codexRecord, codexString } from './protocol.js';
import { codexReasoningChannel } from './textChannels.js';

// ------------------------------------------------------------------------------------------------
//                Stream Vocabulary
// ------------------------------------------------------------------------------------------------

interface CodexDeltaDefinition {
  readonly streamKind: AgentContentStreamKind;
  /** The part whose native position the piece advances, sharing the public stream with the other parts. */
  readonly part?: (params: CodexJsonObject) => string;
}

/** The channel of a stream Codex does not split into parts: an item's start and completion copy the same text. */
const TEXT = 'text';
const summaryChannel = (index: unknown) => codexReasoningChannel('summary', index);
const contentChannel = (index: unknown) => codexReasoningChannel('content', index);
const summaryPart = (params: CodexJsonObject) => summaryChannel(params.summaryIndex);

const CODEX_DELTA_METHODS: Readonly<Record<string, CodexDeltaDefinition>> = {
  'item/agentMessage/delta': {
    streamKind: 'assistant_text',
  },
  'item/plan/delta': {
    streamKind: 'plan_text',
  },
  'item/reasoning/summaryTextDelta': {
    streamKind: 'reasoning_summary',
    part: summaryPart,
  },
  'item/reasoning/textDelta': {
    streamKind: 'reasoning_text',
    part: (params) => contentChannel(params.contentIndex),
  },
  'item/commandExecution/outputDelta': {
    streamKind: 'command_output',
  },
  'item/fileChange/outputDelta': {
    streamKind: 'file_change_output',
  },
};

/** Codex names the item every piece belongs to; a piece without one cannot be placed, and no item is invented for it. */
function deltaItemId(params: CodexJsonObject): string {
  if (codexString(params.itemId) === undefined) throw new CodexItemMappingError('codex_delta_item_id_missing');
  return codexItemId(params, '');
}

/** A piece's evidence omits its text: the stream publishes it, holding a credential split across pieces until it is whole. */
function withoutDeltaText(params: CodexJsonObject): CodexJsonObject {
  const { threadId, turnId, itemId, summaryIndex, contentIndex } = params;
  return {
    ...(threadId === undefined ? {} : { threadId }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(itemId === undefined ? {} : { itemId }),
    ...(summaryIndex === undefined ? {} : { summaryIndex }),
    ...(contentIndex === undefined ? {} : { contentIndex }),
    delta: { omitted: true },
  };
}

/** The thread an item belongs to: a subagent's pieces carry its own thread. */
const itemThread = (params: CodexJsonObject, context: CodexRuntimeMappingContext) =>
  codexString(params.threadId) ?? context.providerThreadId;

/** Held text, published as Codex text of the piece it came from. */
function heldEvents(held: readonly CodexHeldText[], context: CodexRuntimeMappingContext): ProviderMappedProviderObservation[] {
  return held.flatMap((piece) => codexGuardedHoldChunks(piece).map((delta) =>
    createCodexRuntimeEvent(context, piece.hold.source.method, piece.hold.source.params, {
      type: 'content.delta',
      providerRefs: codexProviderRefs(piece.hold.source.params),
      payload: { itemId: piece.hold.item, streamKind: piece.hold.stream, delta },
    })));
}

/** The text the streams of item `itemId` (in the thread `params` names) held back, published before its outcome. */
export function codexEndedDeltaEvents(
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  itemId: string,
  close = true,
): ProviderMappedProviderObservation[] {
  const thread = itemThread(params, context);
  return heldEvents(codexEndedStreams((hold) => hold.thread === thread && hold.item === itemId, close), context);
}

/** The text the streams `select` picks held back, published as their items' own text as a teardown ends them. */
export function codexHeldDeltaEvents(
  select: (hold: CodexTextHold) => boolean,
  context: CodexRuntimeMappingContext,
): ProviderMappedProviderObservation[] {
  return withCodexDisplay(context.display ?? CODEX_RAW_DISPLAY, () => heldEvents(codexEndedStreams(select), context));
}

const SAMPLING_STREAMS = new Set<AgentContentStreamKind>(['assistant_text', 'plan_text', 'reasoning_summary', 'reasoning_text']);

/** A retry ends output from the failed sampling attempt. Native tools can still be running. */
export function codexRetryDeltaEvents(params: CodexJsonObject, context: CodexRuntimeMappingContext): ProviderMappedProviderObservation[] {
  const thread = itemThread(params, context);
  const turn = codexString(params.turnId);
  return heldEvents(codexRestartNativeValues((hold) => hold.thread === thread && hold.source.params.turnId === turn
    && SAMPLING_STREAMS.has(hold.stream)), context);
}

// ------------------------------------------------------------------------------------------------
//                Item Text Copies
// ------------------------------------------------------------------------------------------------

interface CodexItemText {
  readonly stream: AgentContentStreamKind;
  readonly channel: string;
  readonly partIndex?: number;
  readonly text: unknown;
}

const entries = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** The text an item reports whole, on the channel its pieces stream. */
function itemTexts(item: CodexJsonObject): readonly CodexItemText[] {
  switch (item.type) {
    case 'agentMessage': return [{ stream: 'assistant_text', channel: TEXT, text: item.text }];
    case 'plan': return [{ stream: 'plan_text', channel: TEXT, text: item.text }];
    case 'reasoning': return [
      ...entries(item.summary).map((text, index): CodexItemText => ({ stream: 'reasoning_summary', channel: summaryChannel(index), partIndex: index, text })),
      ...entries(item.content).map((text, index): CodexItemText => ({ stream: 'reasoning_text', channel: contentChannel(index), partIndex: index, text })),
    ];
    case 'commandExecution': return [{ stream: 'command_output', channel: TEXT, text: item.aggregatedOutput }];
    default: return [];
  }
}

/** A continuing snapshot contributes its suffix. A divergent copy stays owned until the item settles. */
export function codexItemText(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  completion: boolean,
  closes: boolean,
): { events: ProviderMappedProviderObservation[]; divergent: boolean } {
  const item = codexRecord(params.item);
  const source: CodexJsonObject = { threadId: params.threadId, turnId: params.turnId, itemId: item.id };
  const from = method === 'item/started' ? 'start' : closes ? 'final' : 'copy';
  const itemId = codexItemId(params, '');
  const thread = itemThread(params, context);
  // Codex starts each new sampling attempt's plan empty, with the same turn-derived ID.
  // A text-bearing start can be a running copy and still advances the current position.
  const events = from === 'start' && item.type === 'plan' && item.text === ''
    ? heldEvents(codexRestartNativeValues((hold) => hold.thread === thread && hold.item === itemId && hold.stream === 'plan_text'), context)
    : [];
  const copies = itemTexts(item).flatMap(({ stream, channel, partIndex, text }) => {
    if (typeof text !== 'string') return [];
    const hold: CodexTextHold = { thread, item: itemId, stream, channel, source: { method, params: source } };
    return [{ hold, partIndex, text }];
  });
  if (completion) codexProveTextCopies(copies);
  let divergent = false;
  for (const { hold, partIndex, text } of copies) {
    const { stream } = hold;
    const extension = codexTextExtension(hold, text);
    if (completion) {
      codexQueueFinalText(hold, extension === undefined ? text : undefined, partIndex);
      divergent ||= extension === undefined;
    }
    if (from !== 'start' && !extension) continue;
    for (const delta of codexContentDeltas(text, stream, hold, from)) {
      events.push(createCodexRuntimeEvent(context, method, source, {
        type: 'content.delta',
        providerRefs: codexProviderRefs(source),
        payload: { itemId: hold.item, streamKind: stream, delta },
      }));
    }
  }
  return { events, divergent };
}

export function withCodexFilePreview<T>(
  hints: CodexRuntimeMappingHints, itemId: string, map: () => T,
): T {
  const previews = hints.observations?.filePreviewEdits;
  if (!previews) return map();
  const edits = previews.get(itemId) ?? new Set<string>();
  const result = withCodexPromptEdits(edits, map);
  if (edits.size > 0) previews.set(itemId, edits);
  return result;
}

/** Whole patch values are observations of a path's changes, separate from apply_patch's streamed output. */
export function codexFileChangeDiffs(
  method: string,
  params: CodexJsonObject,
  changes: unknown,
  context: CodexRuntimeMappingContext,
): ProviderMappedProviderObservation[] {
  const item = deltaItemId(params);
  const { threadId, turnId, itemId } = params;
  const source = { threadId, turnId, itemId };
  const repeatedPaths = new Map<string, number>();
  const copies = entries(changes).flatMap((candidate) => {
    const change = codexRecord(candidate);
    if (typeof change.diff !== 'string') return [];
    const path = codexString(change.path) ?? '';
    const occurrence = repeatedPaths.get(path) ?? 0;
    repeatedPaths.set(path, occurrence + 1);
    const stream = 'file_change_output';
    const hold = { thread: itemThread(params, context), item, stream, channel: JSON.stringify([path, occurrence]), source: { method, params: source } } as const;
    return [{ hold, text: change.diff }];
  });
  return copies.flatMap(({ hold, text }) => codexContentDeltas(text, hold.stream, hold, 'patch')
    .map((delta) => createCodexRuntimeEvent(context, method, source, {
      type: 'content.delta',
      providerRefs: codexProviderRefs(source),
      payload: { itemId: item, streamKind: hold.stream, delta },
    })));

}

// ------------------------------------------------------------------------------------------------
//                Public Delta Mapper
// ------------------------------------------------------------------------------------------------

export function mapCodexDeltaNotification(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints = {},
): CodexMappedMessage | null {
  if (method === 'item/fileChange/patchUpdated') {
    const itemId = deltaItemId(params);
    return withCodexFilePreview(hints, itemId, () => {
      const details = fileChangeDetails(params.changes, context);
      return { events: [
        createCodexRuntimeEvent(context, method, params, {
          type: 'item.updated',
          providerRefs: codexProviderRefs(params),
          payload: { itemId, itemKind: 'file_change', status: 'in_progress', ...(details ? { details } : {}) },
        }),
        ...codexFileChangeDiffs(method, params, params.changes, context),
      ] };
    });
  }
  const definition = CODEX_DELTA_METHODS[method];
  if (!definition) return method === 'item/reasoning/summaryPartAdded' ? { events: [] } : null;
  const itemId = deltaItemId(params);
  const hold: CodexTextHold = {
    thread: itemThread(params, context), item: itemId, stream: definition.streamKind,
    channel: definition.part?.(params) ?? TEXT, source: { method, params: withoutDeltaText(params) },
  };
  return {
    events: codexContentDeltas(params.delta, definition.streamKind, hold).map((delta) =>
      createCodexRuntimeEvent(context, method, hold.source.params, {
        type: 'content.delta',
        providerRefs: codexProviderRefs(params),
        payload: { itemId, streamKind: definition.streamKind, delta },
      })),
  };
}
