// ------------------------------------------------------------------------------------------------
//                textChannels.ts - One published position and one credential hold per Codex content channel - Dependencies: credentials
// ------------------------------------------------------------------------------------------------

import { createHash, type Hash } from 'node:crypto';

import type { AgentContentStreamKind } from '@agen-ai/agent-protocol';

import type { CodexCredentialSet } from './credentials.js';
import { codexLiteralProjection, createCodexStreamCredentials, joinCodexProjections, sliceCodexProjection,
  type CodexReplacementSpan, type CodexValueProjection } from './streamCredentials.js';
import type { CodexJsonObject } from './protocol.js';

/** Whose text a source continues: the item's own thread, the item, its public stream, and its native channel. */
export interface CodexTextHold {
  readonly thread: string;
  readonly item: string;
  readonly stream: AgentContentStreamKind;
  readonly channel: string;
  /** The native message the held text came from, cited when it is published. */
  readonly source: Readonly<{ method: string; params: CodexJsonObject }>;
}

export interface CodexHeldText {
  readonly hold: CodexTextHold;
  readonly text: string;
  readonly replacements?: readonly CodexReplacementSpan[];
}

export interface CodexFinalText {
  readonly hold: CodexTextHold;
  readonly partIndex?: number;
  readonly text: string;
}

/**
 * How a source reports a channel's text: a piece Codex streamed; the item's start, whose text Codex's pieces
 * follow (Codex streams only what follows the text it started an item with: core `session/turn.rs:3221-3264`);
 * or a copy of the channel's whole text so far, such as a completed item's.
 */
export type CodexTextSource = 'piece' | 'start' | 'copy' | 'final' | 'patch';

export interface CodexTextChannels {
  readonly streamed: (hold: CodexTextHold, value: string, from?: CodexTextSource) => readonly CodexHeldText[];
  /** The suffix that continues a channel, or undefined when the snapshot has a different value. */
  readonly extension: (hold: CodexTextHold, copy: string) => string | undefined;
  /** Settle the prior attempt's native value while retaining the channel's position and public view. */
  readonly restartValues: (select: (hold: CodexTextHold) => boolean) => readonly CodexHeldText[];
  readonly proveCopies: (copies: readonly CodexHeldText[]) => void;
  readonly queueFinal: (hold: CodexTextHold, text: string | undefined, partIndex?: number) => void;
  readonly takeFinal: (item: string) => readonly CodexFinalText[];
  readonly recordProjection: (hold: CodexTextHold, text: CodexValueProjection) => void;
  readonly projected: (hold: Omit<CodexTextHold, 'source' | 'channel'> & { channel?: string }) => string | undefined;
  readonly clearProjections: () => void;
  /** Ends the selected channels, releasing their outstanding text in arrival order. */
  readonly ended: (select: (hold: CodexTextHold) => boolean, close?: boolean) => readonly CodexHeldText[];
}

interface Channel {
  readonly hold: CodexTextHold;
  position: number;
  digest: Hash;
  pieces: number;
  streaming: boolean;
}

const digestOf = (text: string) => createHash('sha256').update(text, 'utf16le').digest('hex');
const key = (hold: Omit<CodexTextHold, 'source'>) => JSON.stringify([hold.thread, hold.item, hold.stream, hold.channel]);
export const codexReasoningChannel = (kind: 'summary' | 'content', index: unknown) => `${kind}:${JSON.stringify(index ?? null)}`;
const publicKey = (hold: Pick<CodexTextHold, 'thread' | 'item' | 'stream'>) => JSON.stringify([hold.thread, hold.item, hold.stream]);
const EVIDENCE_TEXT_LIMIT = 8_000;

type Stream = ReturnType<typeof createCodexStreamCredentials<Channel>>;
type Projection = CodexValueProjection & Readonly<{ resolved: readonly string[]; full?: true }>;

/** Native positions recognize copies. One credential stream owns each item's public release order. */
export function createCodexTextChannels(credentials: CodexCredentialSet): CodexTextChannels {
  const channels = new Map<string, Channel>();
  const streams = new Map<string, { hold: CodexTextHold; guard: Stream }>();
  const projections = new Map<string, Projection>();
  const publicProjections = new Map<string, Projection>();
  const pendingFinals = new Map<string, CodexFinalText>();
  const finals = new Map<string, CodexFinalText[]>();

  function remember(target: typeof projections, id: string, text: CodexValueProjection): void {
    const previous = target.get(id);
    if (previous?.full) return;
    const combined = previous === undefined ? text : joinCodexProjections([previous, text]);
    const full = combined.text.length >= EVIDENCE_TEXT_LIMIT;
    const projection = full ? sliceCodexProjection(combined, 0, EVIDENCE_TEXT_LIMIT) : combined;
    target.set(id, { ...projection, text: credentials.passed(projection.text), resolved: previous?.resolved ?? credentials.values(), ...(full ? { full: true } : {}) });
  }

  function opened(hold: CodexTextHold): Channel {
    const id = key(hold);
    const channel = channels.get(id) ?? {
      hold, position: 0, digest: createHash('sha256'), pieces: 0, streaming: false,
    };
    channels.set(id, channel);
    return channel;
  }

  function streamFor(hold: CodexTextHold): Stream {
    const id = publicKey(hold);
    let stream = streams.get(id);
    if (!stream) {
      stream = { hold, guard: createCodexStreamCredentials(credentials.values, true) };
      streams.set(id, stream);
    }
    return stream.guard;
  }

  function released(guard: Stream): CodexHeldText[] {
    return guard.drain().map(({ owner, text, replacements }) => ({ hold: owner.hold, text: credentials.passed(text), replacements }));
  }

  function publish(channel: Channel, text: string): readonly CodexHeldText[] {
    if (text.length === 0) return [];
    const stream = streamFor(channel.hold);
    channel.position += text.length;
    channel.digest.update(text, 'utf16le');
    if (!projections.has(key(channel.hold))) projections.set(key(channel.hold), { ...codexLiteralProjection(''), resolved: credentials.values() });
    stream.append(channel, text);
    return released(stream);
  }

  const extension = (hold: CodexTextHold, copy: string): string | undefined => {
    const channel = channels.get(key(hold));
    if (channel === undefined) return copy;
    if (copy.length < channel.position || digestOf(copy.slice(0, channel.position)) !== channel.digest.copy().digest('hex')) return undefined;
    return copy.slice(channel.position);
  };

  return {
    streamed(hold, value, from = 'piece') {
      if (from !== 'piece') {
        const suffix = extension(hold, value);
        if (from === 'patch' && suffix === undefined) {
          const channel = opened(hold);
          streamFor(hold).finish(channel);
          channels.delete(key(hold));
          return publish(opened(hold), value);
        }
        if (!suffix) return [];
        const channel = opened(hold);
        const text = publish(channel, suffix);
        if (from === 'start' && !channel.streaming) channel.pieces = Math.min(value.length, channel.position);
        return text;
      }
      const channel = opened(hold);
      const start = channel.pieces;
      channel.pieces += value.length;
      channel.streaming = true;
      return publish(channel, value.slice(Math.max(0, channel.position - start)));
    },
    extension,
    restartValues(select) {
      const guards = new Set<Stream>();
      for (const channel of channels.values()) {
        if (!select(channel.hold)) continue;
        const guard = streamFor(channel.hold);
        guard.finish(channel);
        guards.add(guard);
      }
      return [...guards].flatMap(released);
    },
    proveCopies(copies) {
      const groups = new Map<Stream, { owner: Channel | undefined; text: string }[]>();
      for (const { hold, text } of copies) {
        const guard = streams.get(publicKey(hold))?.guard;
        if (!guard) continue;
        const entries = groups.get(guard) ?? [];
        entries.push({ owner: channels.get(key(hold)), text });
        groups.set(guard, entries);
      }
      for (const [guard, entries] of groups) guard.proveCopies(entries);
    },
    queueFinal(hold, text, partIndex) {
      if (text === undefined) pendingFinals.delete(key(hold));
      else pendingFinals.set(key(hold), { hold, text, ...(partIndex === undefined ? {} : { partIndex }) });
    },
    takeFinal(item) {
      const values = finals.get(item) ?? [];
      finals.delete(item);
      return values;
    },
    recordProjection(hold, text) {
      remember(projections, key(hold), text);
      remember(publicProjections, publicKey(hold), text);
    },
    projected(hold) {
      const projection = hold.channel === undefined ? publicProjections.get(publicKey(hold))
        : projections.get(key({ ...hold, channel: hold.channel }));
      return projection ? credentials.passed(credentials.withoutExposed(projection.text, projection.resolved)) : undefined;
    },
    clearProjections() {
      for (const id of projections.keys()) if (!channels.has(id)) projections.delete(id);
      for (const id of publicProjections.keys()) if (!streams.has(id)) publicProjections.delete(id);
    },
    ended(select, close = true) {
      const settled: CodexHeldText[] = [];
      const endingCopies = close ? [...pendingFinals].filter(([, { hold }]) => select(hold)) : [];
      for (const [id, copy] of endingCopies) {
        pendingFinals.delete(id);
        const values = finals.get(copy.hold.item) ?? [];
        values.push(copy);
        finals.set(copy.hold.item, values);
      }
      for (const [id, stream] of streams) {
        if (!select(stream.hold)) continue;
        if (close) stream.guard.settle();
        settled.push(...released(stream.guard));
        if (close) streams.delete(id);
      }
      if (close) for (const [id, channel] of channels) {
        if (select(channel.hold)) channels.delete(id);
      }
      return settled;
    },
  };
}
