// ------------------------------------------------------------------------------------------------
//                publication.ts - Ordered output, item ownership and bounded buffering
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  AGENT_PROTOCOL_EVENT_BYTES_LIMIT, AGENT_PROTOCOL_TEXT_MAX_LENGTH, AGENT_PROTOCOL_VERSION,
  parseAgentProviderConversationId, parseAgentProviderHistoryAnchor, parseAgentProviderItemRef,
  parseAgentProviderRequestRef, parseAgentProviderTurnRef,
  type AgentContentStreamKind, type AgentEvent, type AgentItemSnapshot, type AgentItemStatus, type AgentPlanStep,
  type AgentProviderRefs,
} from '@agen-ai/agent-protocol';
import { createProviderRuntimeEvent, type ProviderEventContext } from '@agen-ai/provider-kit';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { CURSOR_RUN_SELECTION_SOURCE, parseCursorRunSelection, type CursorRunSelection } from '../runSelection.js';
import type { CursorDisplay } from './display.js';
import { cursorPublishedText, fitCursorText, isCursorPublishedText, projectCursorSpan, sliceCursorText,
  type CursorPublishedText, type CursorTextView } from './textGuard.js';

const referenceParsers = {
  conversationId: parseAgentProviderConversationId,
  historyAnchor: parseAgentProviderHistoryAnchor,
  turnId: parseAgentProviderTurnRef,
  itemId: parseAgentProviderItemRef,
  requestId: parseAgentProviderRequestRef,
} as const;
export type CursorReferences = Partial<Record<keyof AgentProviderRefs | 'mcpServerId' | 'mcpToolId', string>>;
type PublicReferences = {
  readonly providerRefs?: AgentProviderRefs;
  readonly source?: { method: 'cursor.native_identifiers'; payload: CursorReferences }
    | { method: typeof CURSOR_RUN_SELECTION_SOURCE; payload: CursorRunSelection };
};

type Item = Omit<AgentItemSnapshot, 'itemId' | 'status' | 'title' | 'summary' | 'details'> & {
  title?: CursorPublishedText;
  summary?: CursorPublishedText;
  details?: unknown;
};
type PublishedItem = Omit<AgentItemSnapshot, 'itemId' | 'status' | 'details'> & { details?: unknown };
type TextWriter = {
  kind: AgentContentStreamKind;
  reader: CursorTextView<boolean>;
  ended?: true;
  replacement?: string;
  later?: string | undefined;
};
type TextFragment = { writer: TextWriter; length: number };
type OpenItem = {
  id: string;
  item: PublishedItem;
  refs: (() => CursorReferences | undefined) | undefined;
  text: Map<string, TextWriter>;
  pending: TextFragment[];
  publicPending: number;
  close?: () => void;
  orderRelaxed?: true;
};
type Frame = { value: AgentProviderOutput; bytes: number };
type Write = { frames: readonly Frame[]; offset: number };

export function createCursorPublication(context: ProviderEventContext, display: CursorDisplay,
  limits: { bytes: number; items: number }, orderRelaxed: (kind?: 'child') => void) {
  const queue: Frame[] = [];
  const writes: Write[] = [];
  const open = new Map<string, OpenItem>();
  const refusedReferences = new Set<string>();
  type PublicOwner = { entry: OpenItem; kind: AgentContentStreamKind };
  type PublicView = CursorTextView<PublicOwner>;
  const streams = new Map<string, PublicView>();
  let buffered = 0;
  let notify: (() => void) | undefined;
  let done = false;
  let abandoned = false;
  let tearingDown = false;
  const backpressure = new Set<() => void>();
  function releaseWriters() {
    for (const release of backpressure) release();
    backpressure.clear();
  }

  function frame(value: AgentProviderOutput): Frame {
    const bytes = value.kind === 'artifact' && value.candidate.source.kind === 'bytes'
      ? value.candidate.source.bytes.byteLength
      : Buffer.byteLength(JSON.stringify(value));
    return { value, bytes };
  }

  function belowWatermark() {
    return !writes.length && (!queue.length || queue.length * 2 < limits.items && buffered * 2 < limits.bytes);
  }

  function admitWrites() {
    const empty = queue.length === 0;
    while (writes.length) {
      const write = writes[0]!;
      const next = write.frames[write.offset]!;
      // A single protocol frame is indivisible. Give it the entire queue
      // when its serialized size alone exceeds the requested byte budget.
      if (queue.length && (queue.length >= limits.items || buffered + next.bytes > limits.bytes)) break;
      queue.push(next);
      buffered += next.bytes;
      if (++write.offset === write.frames.length) writes.shift();
    }
    if (empty && queue.length) notify?.();
    if (belowWatermark()) releaseWriters();
  }

  function write(frames: readonly Frame[]) {
    if (done || abandoned || !frames.length) return;
    writes.push({ frames, offset: 0 });
    admitWrites();
  }

  function push(value: AgentProviderOutput) {
    write([frame(value)]);
  }

  function observation(type: AgentEvent['type'], payload: unknown, { providerRefs, source }: PublicReferences = {},
    occurredAt = new Date().toISOString()) {
    return createProviderRuntimeEvent({ context, occurredAt,
      event: { type, payload, ...(providerRefs ? { providerRefs } : {}) }, ...(source ? { source } : {}) });
  }

  function terminal(payload: unknown, selection: CursorRunSelection) {
    const occurredAt = new Date().toISOString();
    const create = (report: CursorRunSelection) => observation('turn.completed', payload,
      { source: { method: CURSOR_RUN_SELECTION_SOURCE, payload: report } }, occurredAt);
    // Normalization can redact or truncate evidence. Only enqueue a lossless
    // report, without changing the portable completion or emitting a second one.
    function checked() {
      try {
        const output = create(selection);
        if (output.evidence?.truncated) return create({ kind: 'unavailable', reason: 'limit' });
        if (isDeepStrictEqual(parseCursorRunSelection(output.evidence), selection)) return output;
      } catch { /* An unreadable attachment cannot stand in for the original. */ }
      return create({ kind: 'unavailable', reason: 'invalid' });
    }
    push(checked());
  }

  function admitNativeReference(field: string, value: string) {
    if (!display.isProtectedIdentifier(value)) return true;
    const refusal = JSON.stringify([field, value]);
    if (!refusedReferences.has(refusal)) {
      refusedReferences.add(refusal);
      push(observation('runtime.warning', { code: 'cursor_optional_identifier_private',
        message: 'Cursor supplied an optional reference equal to a protected value.',
        context: { component: 'provider_reference', operation: field },
      }));
    }
    return false;
  }

  function references(source?: CursorReferences): PublicReferences {
    if (!source) return {};
    const portable: AgentProviderRefs = {};
    const native: CursorReferences = {};
    for (const field of ['conversationId', 'historyAnchor', 'turnId', 'itemId', 'requestId', 'mcpServerId', 'mcpToolId'] as const) {
      const value = source[field];
      if (value === undefined || !admitNativeReference(field, value)) continue;
      if (field === 'mcpServerId' || field === 'mcpToolId') native[field] = value;
      else {
        try { Object.assign(portable, { [field]: referenceParsers[field](value) }); }
        catch { native[field] = value; }
      }
    }
    return {
      ...(Object.keys(portable).length ? { providerRefs: portable } : {}),
      // Observation evidence carries native IDs outside the portable grammar.
      ...(Object.keys(native).length ? { source: { method: 'cursor.native_identifiers', payload: native } } : {}),
    };
  }

  function event(type: AgentEvent['type'], payload: unknown, providerRefs?: CursorReferences) {
    push(observation(type, payload, references(providerRefs)));
  }

  function plan(steps: readonly AgentPlanStep[], refs?: CursorReferences) {
    const type = 'turn.plan.updated';
    const { providerRefs, source } = references(refs);
    const payload = { steps: [] as typeof steps[number][] };
    const occurredAt = new Date().toISOString();
    let remaining = AGENT_PROTOCOL_EVENT_BYTES_LIMIT - Buffer.byteLength(JSON.stringify({
      protocolVersion: AGENT_PROTOCOL_VERSION, ...context, type, occurredAt, payload, ...(providerRefs ? { providerRefs } : {}),
    }));
    // Each event replaces the plan. Keep the longest prefix that fits one snapshot.
    for (const step of steps) {
      remaining -= Buffer.byteLength(JSON.stringify(step)) + Number(payload.steps.length > 0);
      if (remaining < 0) break;
      payload.steps.push(step);
    }
    push(createProviderRuntimeEvent({ context, occurredAt, event: { type, payload, ...(providerRefs ? { providerRefs } : {}) },
      ...(source ? { source } : {}) }));
  }

  function update(key: string, item: Item, status: 'in_progress' | 'pending' = 'in_progress', refs?: () => CursorReferences | undefined) {
    const existing = open.get(key);
    const published = itemSnapshot(item);
    if (existing) {
      event('item.updated', { itemId: existing.id, ...published, status }, existing.refs?.());
      existing.item = published;
    } else {
      const id = randomUUID();
      event('item.started', { itemId: id, ...published, status }, refs?.());
      open.set(key, { id, item: published, refs, text: new Map(), pending: [], publicPending: 0 });
    }
  }

  function content(entry: OpenItem, kind: AgentContentStreamKind, delta: CursorPublishedText) {
    // A policy rewrite can span multiple stream events. Generated masks
    // are small enough to keep within a single protocol delta.
    let pending = delta.text.length <= AGENT_PROTOCOL_TEXT_MAX_LENGTH ? delta
      : cursorPublishedText(delta.text, delta.spans.filter((span) => span.kind === 'mask'));
    while (pending.text) {
      const chunk = fitCursorText(pending, { limit: AGENT_PROTOCOL_TEXT_MAX_LENGTH });
      event('content.delta', { itemId: entry.id, streamKind: kind, delta: chunk.text }, entry.refs?.());
      pending = sliceCursorText(pending, chunk.text.length);
    }
  }

  function projectedDelta(key: string, kind: AgentContentStreamKind, delta: CursorPublishedText) {
    const entry = open.get(key);
    if (entry) content(entry, kind, delta);
  }

  function streamKey(entry: OpenItem, kind: AgentContentStreamKind) {
    return kind === 'assistant_text' || kind === 'reasoning_text' ? kind : entry.id;
  }

  function drainPublic(view: PublicView, end: boolean) {
    for (const span of view.take(Infinity, end).parts) {
      const { entry, kind } = span.owner;
      content(entry, kind, display.release(kind, projectCursorSpan(span)));
      entry.publicPending -= span.text.length;
      if (!entry.publicPending) entry.close?.();
    }
  }

  function appendText(entry: OpenItem, kind: AgentContentStreamKind, raw: string, channel: string, replace = false, start = false) {
    let writer = entry.text.get(channel);
    if (writer && replace) {
      writer.replacement = raw;
      writer = undefined;
    }
    if (!raw) return;
    if (!writer) {
      writer = { kind, reader: display.view<boolean>(true) };
      entry.text.set(channel, writer);
    }
    appendFragment(entry, writer, raw, start);
  }

  function appendFragment(entry: OpenItem, writer: TextWriter, value: string, start = false) {
    writer.reader.append(value, true, [], start);
    entry.pending.push({ writer, length: value.length });
  }

  // `start` marks a piece published apart from its channel's stream that still continues its view:
  // D56's rule (4) applies at its start too.
  function delta(key: string, kind: AgentContentStreamKind, raw: string, channel: string = kind, start = false) {
    const entry = open.get(key);
    if (!entry || !raw) return;
    appendText(entry, kind, raw, channel, false, start);
    drainText(entry, false);
  }

  function nativeValue(key: string, kind: AgentContentStreamKind, raw: string) {
    const entry = open.get(key);
    if (!entry || !raw) return;
    // Each complete SDK string ends its own native view. The public
    // item still sees the original text of all values in arrival order.
    appendFragment(entry, { kind, reader: display.view(true), ended: true }, raw);
    drainText(entry, false);
  }

  function endNativeText() {
    for (const entry of open.values()) {
      for (const writer of entry.text.values()) writer.ended = true;
      entry.text.clear();
      drainText(entry, false);
    }
  }

  function textSnapshot(key: string, kind: AgentContentStreamKind, updates: readonly { channel: string; value: string; replace?: boolean }[], final = false) {
    const entry = open.get(key);
    if (!entry || !updates.length) return;
    for (const { channel, value, replace } of updates) appendText(entry, kind, value, channel, replace);
    drainText(entry, final);
  }

  function textEvidence(key: string, later: Readonly<Record<string, string | undefined>>) {
    for (const [channel, writer] of open.get(key)?.text ?? []) {
      writer.later = later[channel];
    }
  }

  function drainText(entry: OpenItem, final: boolean) {
    const { pending } = entry;
    function release(at: number) {
      const { writer } = pending[at]!;
      let leading = 0;
      for (let i = at; i < pending.length; i++) {
        const fragment = pending[i]!;
        if (fragment.length && fragment.writer !== writer) break;
        leading += fragment.length;
      }
      // A replaced value's held tail settles against its replacement whenever that arrives.
      const evidence = writer.replacement ?? (final ? writer.later : undefined);
      if (evidence !== undefined) writer.reader.addEvidence(evidence);
      const result = writer.reader.take(leading, final || writer.ended === true || writer.replacement !== undefined);
      if (!result.consumed) return false;
      let remaining = result.consumed;
      for (let i = at; i < pending.length && remaining; i++) {
        const fragment = pending[i]!;
        if (fragment.writer !== writer) continue;
        const consumed = Math.min(remaining, fragment.length);
        fragment.length -= consumed;
        remaining -= consumed;
      }
      const key = streamKey(entry, writer.kind);
      let stream = streams.get(key);
      if (!stream) streams.set(key, stream = display.view<PublicOwner>());
      for (const span of result.parts) {
        if (!span.owner) continue;
        entry.publicPending += span.text.length;
        stream.append(span.text, { entry, kind: writer.kind }, span.marks);
      }
      drainPublic(stream, false);
      return true;
    }
    while (pending.length) {
      if (!pending[0]!.length) { pending.shift(); continue; }
      if (release(0)) continue;
      // An application read cannot resolve this wait. Give the other
      // channel's classified data room to leave while its own hold stays safe.
      if (pending.length > limits.items || pending.reduce((sum, fragment) => sum + fragment.length, 0) * 2 > limits.bytes) {
        const blocked = new Set([pending[0]!.writer]);
        let moved = false;
        for (const [i, fragment] of pending.entries()) {
          if (!fragment.length || blocked.has(fragment.writer)) continue;
          if (release(i)) moved = true;
          else blocked.add(fragment.writer);
        }
        if (moved && !entry.orderRelaxed) {
          entry.orderRelaxed = true;
          orderRelaxed();
        }
        let kept = 0;
        for (const fragment of pending) if (fragment.length) pending[kept++] = fragment;
        pending.length = kept;
      }
      break;
    }
  }

  function complete(key: string, status: AgentItemStatus, item?: Item) {
    const entry = open.get(key);
    if (!entry) return;
    drainText(entry, true);
    // A cut can settle an item without a new native snapshot. Its observed
    // fields then stay exactly as the reader first received them.
    entry.close = () => {
      delete entry.close;
      const snapshot = item === undefined ? entry.item : itemSnapshot(item);
      event('item.completed', { itemId: entry.id, ...snapshot, status }, entry.refs?.());
    };
    open.delete(key);
    const stream = streams.get(entry.id);
    if (stream) {
      drainPublic(stream, true);
      streams.delete(entry.id);
    }
    if (!entry.publicPending) entry.close?.();
  }

  function itemSnapshot(item: Item): PublishedItem {
    function render(value: unknown): unknown {
      if (isCursorPublishedText(value)) return value.text;
      if (Array.isArray(value)) return value.map((entry: unknown) => render(entry));
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, render(entry)]));
      }
      return value;
    }
    const { title, summary, details, ...rest } = item;
    return {
      ...rest,
      ...(title === undefined ? {} : { title: title.text }),
      ...(summary === undefined ? {} : { summary: summary.text }),
      ...(details === undefined ? {} : { details: render(details) }),
    };
  }

  return {
    push, event, terminal, update, delta, nativeValue, endNativeText, projectedDelta, complete, plan, textSnapshot, textEvidence, references,
    textOverBound(items: number, bytes: number) { return items > limits.items || bytes > limits.bytes; },
    relaxChildTextOrder() { orderRelaxed('child'); },
    waitForConsumer() {
      if (tearingDown || done || abandoned || belowWatermark()) return;
      return new Promise<void>((resolve) => { backpressure.add(resolve); });
    },
    beginTeardown() { tearingDown = true; releaseWriters(); },
    has: (key: string) => open.has(key),
    finish(flush: () => Extract<AgentItemStatus, 'failed' | 'canceled' | 'completed'>, final: () => void) {
      tearingDown = true;
      releaseWriters();
      try {
        const status = flush();
        for (const key of open.keys()) complete(key, status === 'completed' ? 'failed' : status);
        for (const stream of streams.values()) drainPublic(stream, true);
        final();
      } finally {
        done = true;
        notify?.();
      }
    },
    async next(): Promise<IteratorResult<AgentProviderOutput>> {
      while (!queue.length && !done && !abandoned) {
        await new Promise<void>((resolve) => { notify = resolve; });
        notify = undefined;
      }
      const entry = queue.shift();
      if (!entry) return { done: true, value: undefined };
      buffered -= entry.bytes;
      admitWrites();
      return { done: false, value: entry.value };
    },
    abandon() { abandoned = true; queue.length = 0; writes.length = 0; buffered = 0; notify?.(); releaseWriters(); },
  };
}

export type CursorPublication = ReturnType<typeof createCursorPublication>;
export type CursorItem = Item;
