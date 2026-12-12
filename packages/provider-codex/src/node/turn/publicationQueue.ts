// ------------------------------------------------------------------------------------------------
//                publicationQueue.ts - One turn's published items, each held open until it reaches a terminal - Dependencies: mapperEvent
// ------------------------------------------------------------------------------------------------

import type {
  AgentApprovalOption,
  AgentItemId,
  AgentItemSnapshot,
  AgentItemStatus,
  AgentProviderRefs,
  AgentRequestResolution,
} from '@agen-ai/agent-protocol';
import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';

import { createHash } from 'node:crypto';

import { codexAnsweredRequestOutcome, type CodexItemOutcome } from '../itemOutcome.js';
import {
  codexItemId, codexProviderRefs, codexProviderThreadId, createCodexRuntimeEvent, withCodexItemPiece, type CodexItemPiece,
} from '../mapperEvent.js';
import { codexItemFinalContent } from '../mapperFinalContent.js';
import type { CodexMappedMessage, CodexRuntimeMappingContext, CodexSubagentTurnEnd } from '../mapperTypes.js';
import { codexNativeReference } from '../nativeReference.js';
import { codexItemTypeKey } from '../nativeTolerance.js';
import { codexIdString, codexRecord, isCodexAppServerNotification, type CodexAppServerInboundMessage } from '../protocol.js';

type CodexObservation = CodexMappedMessage['events'][number];

/** How Codex's message is mapped: `dropped` when it repeats a completion Codex already reported; `notices` go first. */
export interface CodexItemRoute {
  readonly dropped: boolean;
  readonly notices: readonly CodexObservation[];
  readonly map: <T>(map: () => T) => T;
}

/** A native item's snapshot, its keys in one order, so the same content is the same digest however Codex ordered it. */
function snapshotDigest(value: unknown): string {
  const canonical = (entry: unknown): unknown => Array.isArray(entry) ? entry.map(canonical)
    : entry !== null && typeof entry === 'object'
      ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, canonical((entry as Record<string, unknown>)[key])]))
      : entry;
  return createHash('sha256').update(JSON.stringify(canonical(value)) ?? '').digest('hex');
}

const REPEAT_NOTICES = {
  codex_item_repeat_dropped: 'Codex reported a completion of an item it already reported, with the same content; the repeat is dropped.',
  codex_item_repeat_published_separately: 'Codex reported more of an item this turn already ended; it is published as an item of its own.',
} as const;

/** The terminal an open item gets when its turn leaves without Codex completing it. */
export type CodexItemSettlement = 'canceled' | 'failed';

/**
 * What ended: the session's own turn (by Codex's terminal, or by the execution leaving while Codex runs on),
 * a subagent's turn, or Codex's process, which runs every subagent too (core `agent/control.rs:98-125`).
 */
export type CodexTurnEnd =
  | Readonly<{ kind: 'turn'; settlement: CodexItemSettlement }>
  | Readonly<{ kind: 'subagent_turn' } & CodexSubagentTurnEnd>
  | Readonly<{ kind: 'process' }>;

const TERMINAL_STATUSES = new Set<AgentItemStatus>(['completed', 'failed', 'canceled']);

/** Keep partial native snapshots for teardown. Live events still carry only their own observation. */
function teardownSnapshot(previous: AgentItemSnapshot | undefined, next: AgentItemSnapshot): AgentItemSnapshot {
  if (previous?.itemKind !== next.itemKind) return next;
  if ('details' in previous && 'details' in next) {
    return Object.assign({}, previous, next, { details: { ...previous.details, ...next.details } });
  }
  return Object.assign({}, previous, next);
}

interface OpenItem {
  readonly snapshot: AgentItemSnapshot;
  /** The native method that last reported the item; its closing event cites the same source. */
  readonly source: string;
  readonly providerRefs?: AgentProviderRefs;
  /** A subagent's item: its own turn settles it, and it stays open across the parent's turns until then. */
  readonly subagent: boolean;
  /** The request whose prompt is this item's whole lifecycle, and its options: Codex reports none of its own for it. */
  request?: Readonly<{ requestKey: string; options: readonly AgentApprovalOption[] }>;
}

/**
 * Every item a turn publishes passes through here in native order. An item stays open while a request
 * refers to it and closes when Codex completes it, when its request settles, or when its turn leaves by
 * any path; an item Codex never completed is never reported as completed.
 */
export function createCodexItemPublication() {
  const open = new Map<AgentItemId, OpenItem>();
  const observed = new Set<AgentItemId>();
  /** Items this turn published: a subagent item carried from an earlier turn is not among them until it is. */
  const current = new Set<AgentItemId>();
  const synthetic = new Set<AgentItemId>();
  /** How the member's answer ends the item that is only its request. */
  const answered = new Map<string, CodexItemOutcome>();
  /** Subagent items a turn already left open; each is reported once. */
  const leftOpen = new Set<AgentItemId>();
  /** Items this publication ended: nothing Codex reports later reaches one; it is a repeat or a piece of its own. */
  const ended = new Set<string>();
  /** Per native item: the piece its messages map to (none: Codex's own item), that item, and each completion's digest. */
  const natives = new Map<string, { piece: CodexItemPiece | undefined; current: string; completions: ReadonlySet<string> }>();

  const close = (context: CodexRuntimeMappingContext, item: OpenItem, status: Exclude<CodexItemOutcome, 'unknown'>): CodexObservation[] => {
    open.delete(item.snapshot.itemId);
    leftOpen.delete(item.snapshot.itemId);
    ended.add(item.snapshot.itemId);
    const { fields, warnings } = codexItemFinalContent(item.snapshot.itemId, context, item.source, item.providerRefs);
    return [...warnings, createCodexRuntimeEvent(context, item.source, {}, {
      type: 'item.completed',
      ...(item.providerRefs === undefined ? {} : { providerRefs: item.providerRefs }),
      payload: { ...item.snapshot, ...fields, status },
    })];
  };
  const answer = (item: OpenItem) => {
    const outcome = item.request === undefined ? undefined : answered.get(item.request.requestKey);
    return outcome === 'unknown' ? undefined : outcome;
  };
  const settleItems = (items: readonly OpenItem[], settlement: CodexItemSettlement, context: CodexRuntimeMappingContext) =>
    items.flatMap((item) => close(context, item, answer(item) ?? settlement));
  const requestItem = (requestKey: string) => [...open.values()].find((item) => item.request?.requestKey === requestKey);
  const stillOpen = (context: CodexRuntimeMappingContext, item: OpenItem): CodexObservation => {
    leftOpen.add(item.snapshot.itemId);
    return createCodexRuntimeEvent(context, item.source, {}, {
      type: 'provider.diagnostic',
      ...(item.providerRefs === undefined ? {} : { providerRefs: item.providerRefs }),
      payload: {
        code: 'codex_subagent_item_open',
        message: 'A Codex subagent item is still open as this turn ends; only the subagent\'s own evidence settles it.',
        context: { operation: item.source, component: 'codex_app_server' },
      },
    });
  };
  /**
   * Closes, in the order each opened, every open item the end is evidence for: the main thread's for its turn,
   * those of a subagent's turn for that turn, and all of them for Codex's process. A subagent's item the
   * parent's turn leaves open stays open with a diagnostic: the parent's end is not the subagent's evidence.
   */
  const settle = (end: CodexTurnEnd, context: CodexRuntimeMappingContext): AgentProviderEventOutput[] => {
    const items = [...open.values()];
    if (end.kind === 'process') return settleItems(items, 'failed', context);
    if (end.kind === 'subagent_turn') {
      return end.providerTurnId === undefined ? [] : settleItems(items.filter(({ subagent, providerRefs }) => subagent
        && providerRefs !== undefined && providerRefs.conversationId === codexNativeReference(end.providerThreadId)
        && (providerRefs.turnId === undefined || providerRefs.turnId === codexNativeReference(end.providerTurnId))), end.settlement, context);
    }
    const closes = (item: OpenItem) => !item.subagent;
    return [
      ...settleItems(items.filter(closes), end.settlement, context),
      ...items.filter((item) => !closes(item) && !leftOpen.has(item.snapshot.itemId)).map((item) => stillOpen(context, item)),
    ];
  };
  /** A carried subagent item a request now names is announced again, so the request's subject is live in this turn. */
  const carried = (itemId: AgentItemId, context: CodexRuntimeMappingContext): CodexObservation[] => {
    const item = open.get(itemId);
    if (!item?.subagent || current.has(itemId)) return [];
    current.add(itemId);
    return [createCodexRuntimeEvent(context, item.source, {}, {
      type: 'item.updated',
      ...(item.providerRefs === undefined ? {} : { providerRefs: item.providerRefs }),
      payload: item.snapshot,
    })];
  };

  return Object.freeze({
    /** Items this execution published, open or not, and those a request started before Codex did. */
    observedItemIds: observed as ReadonlySet<AgentItemId>,
    syntheticApprovalItemIds: synthetic as ReadonlySet<AgentItemId>,
    /**
     * Where Codex's message maps, ahead of the runtime's sequence check. A completion whose snapshot repeats one Codex
     * already reported for the native item is dropped, whether that item ended or a newer piece of it is open. Once an
     * item ended nothing later reaches it: anything else Codex reports for it (a start, identical or not, a differing
     * completion, its output) starts a piece of its own, which the item's later messages map to.
     */
    route(message: CodexAppServerInboundMessage, context: CodexRuntimeMappingContext): CodexItemRoute {
      const params = codexRecord('params' in message ? message.params : undefined);
      const native = codexIdString(codexRecord(params.item).id ?? params.itemId);
      if (native === undefined) return { dropped: false, notices: [], map: (map) => map() };
      const thread = codexProviderThreadId(params);
      const key = JSON.stringify([thread, native]);
      const state = natives.get(key);
      let piece = state?.piece;
      const refs = codexProviderRefs(params);
      const method = 'method' in message ? message.method : 'unknown';
      const notice = (code: keyof typeof REPEAT_NOTICES) => [createCodexRuntimeEvent(context, method, {}, {
        type: 'provider.diagnostic',
        ...(refs === undefined ? {} : { providerRefs: refs }),
        payload: { code, message: REPEAT_NOTICES[code], context: { operation: method, component: 'codex_app_server' } },
      })];
      const lifecycle = isCodexAppServerNotification(message) && (message.method === 'item/started' || message.method === 'item/completed');
      const completion = lifecycle && method === 'item/completed' ? snapshotDigest(params.item) : undefined;
      const completions = state?.completions ?? new Set<string>();
      if (completion !== undefined && completions.has(completion)) {
        return { dropped: true, notices: notice('codex_item_repeat_dropped'), map: (map) => map() };
      }
      let notices: CodexObservation[] = [];
      if (ended.has(withCodexItemPiece(piece, () => codexItemId(params, '')))) {
        piece = { thread, item: native, occurrence: (piece?.occurrence ?? 0) + 1 };
        notices = notice('codex_item_repeat_published_separately');
      }
      if (lifecycle || piece !== state?.piece) {
        const current = withCodexItemPiece(piece, () => codexItemId(params, ''));
        natives.set(key, { piece, current, completions: completion === undefined ? completions : new Set([...completions, completion]) });
      }
      return { dropped: false, notices, map: (map) => withCodexItemPiece(piece, map) };
    },
    /**
     * One native message's events, as they will be published. `nativeItem`: Codex's own item lifecycle;
     * `opensApproval`: the message opened an approval, so an item it starts is the request's;
     * `requestSubject`: that item stands only for the request, so it settles with it.
     */
    accept(
      events: readonly CodexObservation[],
      context: CodexRuntimeMappingContext,
      origin: Readonly<{ nativeItem?: boolean; opensApproval?: boolean; requestSubject?: boolean }> = {},
    ): CodexObservation[] {
      const published: CodexObservation[] = [];
      for (const observation of events) {
        const { event } = observation;
        if (event.type === 'request.opened' && event.payload.request.requestKind === 'approval'
          && event.payload.request.subject.kind !== 'plan') {
          published.push(...carried(event.payload.request.subject.itemId, context));
        }
        published.push(observation);
        if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
          const itemId = event.payload.itemId;
          observed.add(itemId);
          current.add(itemId);
          if (origin.nativeItem) synthetic.delete(itemId);
          else if (origin.opensApproval && event.type === 'item.started') synthetic.add(itemId);
          if (event.type === 'item.completed' || TERMINAL_STATUSES.has(event.payload.status)) {
            open.delete(itemId);
            leftOpen.delete(itemId);
            ended.add(itemId);
          } else {
            const previous = open.get(itemId);
            const request = previous?.request;
            const thread = event.providerRefs?.conversationId;
            open.set(itemId, {
              snapshot: teardownSnapshot(previous?.snapshot, event.payload),
              source: observation.evidence?.source ?? event.type,
              ...(event.providerRefs === undefined ? {} : { providerRefs: event.providerRefs }),
              subagent: thread !== undefined && thread !== codexNativeReference(context.providerThreadId),
              ...(request === undefined ? {} : { request }),
            });
          }
        } else if (event.type === 'request.opened' && event.payload.request.requestKind === 'approval'
          && event.payload.request.subject.kind !== 'plan' && origin.requestSubject) {
          const item = open.get(event.payload.request.subject.itemId);
          if (item) item.request = { requestKey: event.payload.request.requestId, options: event.payload.request.options };
        } else if (event.type === 'request.unavailable') {
          const item = requestItem(event.payload.requestId);
          if (item) published.push(...close(context, item, 'canceled'));
        }
      }
      return published;
    },
    /** The member's answer reached Codex while it held the request. */
    answered(requestKey: string, resolution: AgentRequestResolution): void {
      answered.set(requestKey, codexAnsweredRequestOutcome(requestItem(requestKey)?.request?.options ?? [], resolution));
    },
    /** Codex resolved a request the provider answered; an item that was only that request ends as the answer did. */
    resolved(requestKey: string, context: CodexRuntimeMappingContext): CodexObservation[] {
      const item = requestItem(requestKey);
      const outcome = item && answer(item);
      return item && outcome ? close(context, item, outcome) : [];
    },
    settle,
    /** Starts the next turn: only subagent items still open carry over. */
    reset(classifications: Map<string, string> | undefined, filePreviewEdits?: Map<string, Set<string>>): void {
      for (const [itemId, item] of open) if (!item.subagent) open.delete(itemId);
      if (filePreviewEdits?.size) {
        const pendingIds = new Set<string>(open.keys());
        for (const itemId of filePreviewEdits.keys()) if (!pendingIds.has(itemId)) filePreviewEdits.delete(itemId);
      }
      if (classifications) {
        const retained = new Set([...open.values()].flatMap(({ providerRefs: refs }) => refs?.itemId === undefined
          ? [] : [codexItemTypeKey(refs.conversationId, refs.itemId)]));
        for (const key of classifications.keys()) if (!retained.has(key)) classifications.delete(key);
      }
      const requestKeys = new Set([...open.values()].flatMap(({ request }) => request?.requestKey ?? []));
      for (const itemId of observed) if (!open.has(itemId)) observed.delete(itemId);
      for (const itemId of synthetic) if (!open.has(itemId)) synthetic.delete(itemId);
      for (const requestKey of answered.keys()) if (!requestKeys.has(requestKey)) answered.delete(requestKey);
      const openIds = new Set<string>(open.keys());
      for (const [key, state] of natives) if (!openIds.has(state.current)) natives.delete(key);
      ended.clear();
      current.clear();
    },
  });
}

export type CodexItemPublication = ReturnType<typeof createCodexItemPublication>;
