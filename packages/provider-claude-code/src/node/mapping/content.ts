// ------------------------------------------------------------------------------------------------
//                content.ts - One thread's assistant text and thinking as items and deltas (C1)
// ------------------------------------------------------------------------------------------------
// Claude streams each content block (stream_event) and sends an `assistant` frame with the block's whole
// text, all sharing the message id; the block's index is its order within that id. Both sources report
// one channel: the block keeps the text every source has reported so far and publishes only text beyond
// it, so every character is published once and in order. Each block's item is one public stream (D56):
// the stream deltas are one native value, ending at Claude's stop, and each assistant frame another,
// whole when it arrives; the block's stream settles when the item completes or the turn tears down
// (credentialText.ts). An assistant frame that disagrees with the streamed text is never discarded: the
// streamed deltas stay as they were, and the frame's whole text, redacted as one native value, becomes
// the item's final value (its summary, or a sibling item when longer than a summary holds). A block that
// never streamed completes at its assistant frame; a streamed one completes once Claude's stream ends it
// and its frame has arrived, or at the turn's teardown, which settles every stream through `flush`. A
// stream frame whose type a newer release changes is read by its shape (a message, a block, a text
// delta), so its text still reaches the application (D36). The main thread and each subagent have their
// own mapper.

import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, type AgentItemSnapshot } from '@agen-ai/agent-protocol';

import {
  claudeCodeCredentialStream, claudeCodeCredentialText, type ClaudeCodeDraft, type ClaudeCodeSettledStream,
  type ClaudeCodeStreamText,
} from '../credentials.js';
import { displayStreamText, displayText, displayWholeText } from '../displayText.js';
import type { ClaudeCodeFitted } from '../fit.js';
import { nativeArray, nativeCount, nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeOutputSink } from '../turn/publication.js';
import { claudeCodePieceId } from './repeats.js';

type BlockKind = 'assistant_message' | 'reasoning' | 'unknown';

interface Block {
  readonly itemId: string;
  readonly kind: BlockKind;
  /** The item's public stream: the deltas and each assistant frame as native values. */
  readonly text: ClaudeCodeSettledStream;
  streamed: boolean;
  /** The block's native text as far as any source has reported it. */
  seen: string;
  /** Where the stream's next delta starts within the block's text. */
  streamOffset: number;
  /** The stream's native value: a delta that disagrees with the block's text ends it, and the next starts another. */
  streamValue: number;
  frames: number;
  stopped: boolean;
  snapshotted: boolean;
  completed: boolean;
  /** Claude's whole text from an assistant frame that disagrees with the streamed text. */
  final?: string;
}

const STREAM_KIND = { assistant_message: 'assistant_text', reasoning: 'reasoning_text', unknown: 'unknown' } as const;
const streamSource = (block: Block) => `stream:${block.streamValue}`;

/** Claude's block types, then the block's own shape for a type a newer release adds (D36). */
function blockKind(part: NativeRecord): BlockKind | 'tool' {
  const type = part.type;
  if (type === 'text') return 'assistant_message';
  if (type === 'thinking' || type === 'redacted_thinking') return 'reasoning';
  if (type === 'tool_use' || type === 'server_tool_use' || type === 'mcp_tool_use') return 'tool';
  if (typeof part.id === 'string' && typeof part.name === 'string') return 'tool';
  if (typeof part.text === 'string') return 'assistant_message';
  if (typeof part.thinking === 'string') return 'reasoning';
  return 'unknown';
}

export function createClaudeCodeContentMapper(outputs: ClaudeCodeOutputSink) {
  const blocks = new Map<string, Block>();
  /** How many times Claude started each block: a repeated start is a separate piece (session/repeats.ts). */
  const starts = new Map<string, number>();
  const framePositions = new Map<string, number>();
  const streamedPositions = new Map<string, Set<number>>();
  const completedPrefixes = new Map<string, string>();
  let anonymous = 0;
  const framesPerMessage = new Map<string, number>();
  let streamMessageId: string | undefined;

  const key = (messageId: string, index: number) => `${messageId}\0${index}`;
  const itemIdFor = (messageId: string, index: number) =>
    claudeCodePieceId(`claude-message:${messageId}:${index}`, starts.get(key(messageId, index)) ?? 1);

  /** A start for a block already started: the earlier piece publishes what it holds and stays open as Claude left it. */
  function restart(messageId: string, index: number): void {
    const earlier = blocks.get(key(messageId, index));
    if (!earlier) return;
    if (!earlier.completed) publish(earlier, earlier.text.settle());
    completedPrefixes.delete(key(messageId, index));
    blocks.delete(key(messageId, index));
    starts.set(key(messageId, index), (starts.get(key(messageId, index)) ?? 1) + 1);
  }

  function start(messageId: string, index: number, kind: BlockKind, title?: ClaudeCodeFitted): Block {
    const existing = blocks.get(key(messageId, index));
    if (existing) return existing;
    const block: Block = {
      itemId: itemIdFor(messageId, index), kind, text: claudeCodeCredentialStream(), streamed: false, seen: '', streamOffset: 0, streamValue: 0,
      frames: 0, stopped: false, snapshotted: false, completed: false,
    };
    blocks.set(key(messageId, index), block);
    outputs.item('item.started', {
      itemId: block.itemId as never, itemKind: kind, status: 'in_progress',
      ...(title ? { title } : {}),
    } as ClaudeCodeDraft<AgentItemSnapshot>);
    return block;
  }

  /** Text the block's public stream resolved. */
  function publish(block: Block, resolved: ClaudeCodeStreamText): void {
    const text = displayStreamText(resolved, 'delta');
    if (text) outputs.delta(block.itemId, STREAM_KIND[block.kind], text);
  }

  /** Text the native value `source` reports from `start` within the block: only what no source covered yet is new. */
  function advance(block: Block, source: string, start: number, raw: string | undefined): void {
    if (!raw || block.completed) return;
    const covered = block.seen.length - start;
    if (covered < 0 || raw.slice(0, covered) !== block.seen.slice(start, start + raw.length)) {
      if (source === streamSource(block)) {
        publish(block, block.text.end(source));
        block.streamValue += 1;
      }
      return;
    }
    block.seen += raw.slice(covered);
    publish(block, block.text.push(source, start, raw));
  }

  function complete(block: Block): void {
    if (block.completed) return;
    publish(block, block.text.settle());
    block.completed = true;
    // One settlement of Claude's final value: its summary keeps the settlement's spans, and a longer one is a sibling's stream text.
    const final = block.final === undefined ? undefined : displayWholeText(claudeCodeCredentialText(block.final), 'delta');
    const summary = final !== undefined && final.text.length <= AGENT_PROTOCOL_SUMMARY_MAX_LENGTH ? final : undefined;
    outputs.item('item.completed', { itemId: block.itemId as never, itemKind: block.kind, status: 'completed',
      ...(summary !== undefined ? { summary } : {}) } as ClaudeCodeDraft<AgentItemSnapshot>);
    if (final === undefined || summary !== undefined) return;
    const sibling = `${block.itemId}:final`;
    outputs.item('item.started', { itemId: sibling as never, itemKind: block.kind, status: 'in_progress' } as ClaudeCodeDraft<AgentItemSnapshot>);
    outputs.delta(sibling, STREAM_KIND[block.kind], final.text as ClaudeCodeStreamText);
    outputs.item('item.completed', { itemId: sibling as never, itemKind: block.kind, status: 'completed' } as ClaudeCodeDraft<AgentItemSnapshot>);
  }

  /** An assistant frame: a whole native value of the block's stream, or, when it disagrees, the block's final value. */
  function snapshot(block: Block, text: string | undefined): void {
    block.frames += 1;
    if (text !== undefined && !text.startsWith(block.seen) && !block.seen.startsWith(text)) block.final = text;
    else if (text !== undefined && !block.completed) {
      const frame = `frame:${block.frames}`;
      advance(block, frame, 0, text);
      publish(block, block.text.end(frame));
    }
    block.snapshotted = true;
  }

  function stop(block: Block): void {
    block.stopped = true;
    if (!block.completed) publish(block, block.text.end(streamSource(block)));
    settle(block);
  }

  function settle(block: Block): void {
    if (!block.streamed || (block.stopped && block.snapshotted)) complete(block);
  }

  return Object.freeze({
    /** A stream frame of this mapper's thread: the main thread, or one subagent's. */
    stream(event: NativeRecord, messageId?: string): void {
      if (messageId) streamMessageId = messageId;
      const type = event.type;
      const message = nativeRecord(event.message);
      if (type === 'message_start' || (type !== 'message_delta' && nativeString(message.id))) {
        streamMessageId = nativeString(message.id) ?? messageId ?? `anonymous-${++anonymous}`;
        return;
      }
      if (type === 'message_stop' && streamMessageId !== undefined) {
        const prefix = `${streamMessageId}\0`;
        for (const [blockKey, block] of blocks) if (blockKey.startsWith(prefix)) stop(block);
        return;
      }
      const index = nativeCount(event.index);
      if (streamMessageId === undefined || index === undefined) return;
      const content = nativeRecord(event.content_block);
      if (type === 'content_block_start' || (type !== 'content_block_delta' && Object.keys(content).length > 0)) {
        const positions = streamedPositions.get(streamMessageId) ?? new Set<number>();
        positions.add(index);
        streamedPositions.set(streamMessageId, positions);
        const kind = blockKind(content);
        if (kind === 'tool') return;
        if (type === 'content_block_start') restart(streamMessageId, index);
        start(streamMessageId, index, kind, kind === 'unknown' ? displayText(nativeString(content.type), 'title') : undefined)
          .streamed = true;
        return;
      }
      let block = blocks.get(key(streamMessageId, index));
      if (!block) return;
      if (type === 'content_block_stop') return stop(block);
      const change = nativeRecord(event.delta);
      const text = change.type === 'text_delta' || (change.type !== 'thinking_delta' && typeof change.text === 'string')
        ? nativeString(change.text) : typeof change.thinking === 'string' ? nativeString(change.thinking) : undefined;
      if (!text) return;
      if (block.completed) {
        const previous = (completedPrefixes.get(key(streamMessageId, index)) ?? '') + block.seen;
        const covered = block.seen.slice(block.streamOffset, block.streamOffset + text.length);
        const next = text.startsWith(covered) ? text.slice(covered.length) : text;
        block.streamOffset += text.length;
        if (!next) return;
        restart(streamMessageId, index);
        completedPrefixes.set(key(streamMessageId, index), previous);
        block = start(streamMessageId, index, block.kind);
        block.streamed = true;
        advance(block, streamSource(block), 0, next);
        block.streamOffset = next.length;
        return;
      }
      advance(block, streamSource(block), block.streamOffset, text);
      block.streamOffset += text.length;
    },

    /**
     * Teardown: every block's stream settles, so all it holds reaches the application. A block whose assistant
     * frame arrived completes (Claude reported its whole text); any other is left for the turn to settle, never as success.
     */
    flush(): void {
      for (const block of blocks.values()) {
        if (block.snapshotted) complete(block);
        else if (!block.completed) publish(block, block.text.settle());
      }
    },

    /**
     * An assistant frame of this mapper's thread: each text or thinking part is its block's whole text so far. The
     * tool parts are returned so the router can start their items.
     */
    assistant(message: NativeRecord): readonly NativeRecord[] {
      const body = nativeRecord(message.message);
      const frameId = nativeString(message.uuid);
      const messageId = nativeString(body.id) ?? frameId ?? `anonymous-${++anonymous}`;
      const content = nativeArray(body.content).map(nativeRecord);
      const positions = streamedPositions.get(messageId);
      const first = (frameId ? framePositions.get(frameId) : undefined) ?? positions?.values().next().value ?? framesPerMessage.get(messageId) ?? 0;
      if (frameId) framePositions.set(frameId, first);
      framesPerMessage.set(messageId, Math.max(framesPerMessage.get(messageId) ?? 0, first + content.length));
      const tools: NativeRecord[] = [];
      content.forEach((part, offset) => {
        const index = first + offset;
        positions?.delete(index);
        const kind = blockKind(part);
        if (kind === 'tool') {
          tools.push(part);
          return;
        }
        let block = start(messageId, index, kind, kind === 'unknown' ? displayText(nativeString(part.type), 'title') : undefined);
        const raw = kind === 'reasoning' ? nativeString(part.thinking) : nativeString(part.text);
        const position = key(messageId, index);
        let prefix = completedPrefixes.get(position) ?? '';
        if ((block.completed || (frameId && block.snapshotted && raw !== undefined && !raw.startsWith(prefix + block.seen))) && raw !== undefined) {
          const published = prefix + block.seen;
          if (published.startsWith(raw)) return;
          prefix = raw.startsWith(published) ? published : '';
          restart(messageId, index);
          completedPrefixes.set(position, prefix);
          block = start(messageId, index, kind);
        }
        snapshot(block, raw?.startsWith(prefix) ? raw.slice(prefix.length) : raw);
        settle(block);
      });
      return tools;
    },
  });
}

export type ClaudeCodeContentMapper = ReturnType<typeof createClaudeCodeContentMapper>;
