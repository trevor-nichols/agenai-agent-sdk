// ------------------------------------------------------------------------------------------------
//                publication.ts - The one ordered publication queue for a session's outputs (checklist 4)
// ------------------------------------------------------------------------------------------------
// Every output reaches the application through `publish`: an event is built from its draft (fitted text
// converted, credentials.ts) and marked as published output, which the public boundary (credentialPorts.ts)
// rebuilds rather than re-judges when the credential set has grown; the open-item ledger records an item only once its event is valid,
// and the queue holds every output in order: the router stops routing Claude Code's frames while the
// queue is at capacity (session/flow.ts), so nothing accepted is rejected or dropped; only a very large
// safety ceiling, on the count and on each queued output's serialized size, fails the turn, visibly. Stream text is chunked within the protocol's delta limit. Teardown
// completes every open item through `settleOpenItems`, so no exit path leaves an item started.

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH, type AgentItemSnapshot, type AgentProviderRefs, type AgentSessionId, type AgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createProviderRuntimeEvent } from '@agen-ai/provider-kit';

import { claudeCodePublication, claudeCodePublished, type ClaudeCodeDraft, type ClaudeCodeStreamText } from '../credentials.js';
import { claudeCodeProviderFitted } from '../fit.js';

type ClaudeCodeItemDraft = ClaudeCodeDraft<AgentItemSnapshot>;

type ClaudeCodeEventOutputInput = Omit<Parameters<typeof createProviderRuntimeEvent>[0], 'event'> & Readonly<{ event: ClaudeCodeEventInput }>;

/** An event output built from its draft and marked as published output; `fallback` stands in when a later credential makes it invalid. */
export function createClaudeCodeEventOutput(input: ClaudeCodeEventOutputInput, fallback?: () => AgentProviderOutput): AgentProviderOutput {
  const { type, payload, providerRefs } = input.event;
  // A delta carries stream text only, which its public stream settled (delta() is its one way out).
  const make = () => createProviderRuntimeEvent({ ...input, event: { type: type as never,
    payload: type === 'content.delta' ? payload : claudeCodePublication(payload), ...(providerRefs ? { providerRefs } : {}) } });
  return claudeCodePublished(make, fallback ? () => { try { return make(); } catch { return fallback(); } } : make);
}

/** Far past any capacity the router honours: reached only by a single frame expanding without bound. */
export const CLAUDE_CODE_TURN_OUTPUT_CEILING = Object.freeze({ outputs: 1_000_000, bytes: 1_024 * 1_024 * 1_024 });

export class ClaudeCodeOutputOverflowError extends Error {
  constructor() {
    super('Claude Code produced more turn output than the provider can hold.');
    this.name = 'ClaudeCodeOutputOverflowError';
  }
}

type Waiter = (result: IteratorResult<AgentProviderOutput>) => void;

export interface ClaudeCodeEventInput {
  readonly type: string;
  readonly payload: unknown;
  readonly providerRefs?: AgentProviderRefs;
}

/** Where mapped outputs go: the turn's own queue, or an attributed view of it for one of Claude's subagents. */
export interface ClaudeCodeOutputSink {
  event(input: ClaudeCodeEventInput): void;
  delta(itemId: string, streamKind: string, text: ClaudeCodeStreamText): void;
  item(type: 'item.started' | 'item.updated' | 'item.completed', snapshot: ClaudeCodeItemDraft, providerRefs?: AgentProviderRefs): void;
  isOpen(itemId: string): boolean;
  wasCompleted(itemId: string): boolean;
}

/** One reader per turn; each read frees capacity (`onRead`), and request eligibility is tracked at ingress. */
export class ClaudeCodeTurnOutputs implements AsyncIterable<AgentProviderOutput>, ClaudeCodeOutputSink {
  readonly #queue: AgentProviderOutput[] = [];
  /** The UTF-8 size of each queued output's serialized form, in queue order. */
  readonly #sizes: number[] = [];
  readonly #open = new Map<string, ClaudeCodeItemDraft>();
  readonly #completed = new Set<string>();
  /** An item's attribution, kept so teardown completes it with the same attribution it started with. */
  readonly #refs = new Map<string, AgentProviderRefs>();
  #waiter: Waiter | undefined;
  #failure: unknown;
  #ended = false;
  #bytes = 0;

  constructor(readonly sessionId: AgentSessionId, readonly turnId: AgentTurnId, private readonly now: () => Date,
    private readonly onRead: () => void = () => undefined) {}

  get ended(): boolean {
    return this.#ended;
  }

  /** Outputs waiting for the reader. */
  get queued(): number {
    return this.#queue.length;
  }

  event(input: ClaudeCodeEventInput): void {
    // Stream text has one way out, so the backstop knows every delta was settled by its public stream.
    if (input.type === 'content.delta') throw new TypeError('Claude Code stream text is published only through delta().');
    const output = this.#build(input);
    if (output) this.publish(output);
  }

  /** Stream text in order, chunked within the protocol's delta limit without splitting a surrogate pair. */
  delta(itemId: string, streamKind: string, text: ClaudeCodeStreamText, providerRefs?: AgentProviderRefs): void {
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + AGENT_PROTOCOL_TEXT_MAX_LENGTH);
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end -= 1;
      const output = this.#build({ type: 'content.delta', payload: { itemId, streamKind, delta: text.slice(start, end) }, ...(providerRefs ? { providerRefs } : {}) });
      if (output) this.publish(output);
      start = end;
    }
  }

  /** A view whose every output carries `providerRefs`, for a subagent's own items, text and plans. */
  attributed(providerRefs: AgentProviderRefs): ClaudeCodeOutputSink {
    return Object.freeze({
      event: (input: ClaudeCodeEventInput) => this.event({ ...input, providerRefs }),
      delta: (itemId: string, streamKind: string, text: ClaudeCodeStreamText) => this.delta(itemId, streamKind, text, providerRefs),
      item: (type: 'item.started' | 'item.updated' | 'item.completed', snapshot: ClaudeCodeItemDraft, refs?: AgentProviderRefs) =>
        this.item(type, snapshot, { ...providerRefs, ...refs }),
      isOpen: (itemId: string) => this.isOpen(itemId),
      wasCompleted: (itemId: string) => this.wasCompleted(itemId),
    });
  }

  item(type: 'item.started' | 'item.updated' | 'item.completed', snapshot: ClaudeCodeItemDraft, providerRefs?: AgentProviderRefs): void {
    if (this.#completed.has(snapshot.itemId)) return;
    const stored = this.#refs.get(snapshot.itemId);
    const refs = providerRefs ? { ...stored, ...providerRefs } : stored;
    if (refs) this.#refs.set(snapshot.itemId, refs);
    const output = this.#build({ type, payload: snapshot, ...(refs ? { providerRefs: refs } : {}) });
    if (!output) return;
    if (type === 'item.completed') {
      this.#open.delete(snapshot.itemId);
      this.#completed.add(snapshot.itemId);
    } else {
      this.#open.set(snapshot.itemId, snapshot);
    }
    this.publish(output);
  }

  /**
   * A valid output built from its draft and marked as published, or a content-free warning in its place: an invalid output is never
   * recorded or published, and one that a later credential would make invalid is published as that warning.
   */
  #build(input: ClaudeCodeEventInput): AgentProviderOutput | undefined {
    const context = { sessionId: this.sessionId, turnId: this.turnId };
    const occurredAt = this.now().toISOString();
    const invalid = () => createClaudeCodeEventOutput({ context, occurredAt, event: { type: 'runtime.warning',
      payload: { code: 'claude_code_output_invalid', message: claudeCodeProviderFitted('Claude Code output could not be represented.') } } });
    try {
      return createClaudeCodeEventOutput({ context, occurredAt, event: input }, invalid);
    } catch {
      this.publish(invalid());
      return undefined;
    }
  }

  isOpen(itemId: string): boolean {
    return this.#open.has(itemId);
  }

  wasCompleted(itemId: string): boolean {
    return this.#completed.has(itemId);
  }

  publish(output: AgentProviderOutput): void {
    if (this.#ended) return;
    const waiter = this.#waiter;
    if (waiter) {
      this.#waiter = undefined;
      waiter({ value: output, done: false });
      return;
    }
    const size = Buffer.byteLength(JSON.stringify(output));
    if (this.#queue.length >= CLAUDE_CODE_TURN_OUTPUT_CEILING.outputs || this.#bytes + size > CLAUDE_CODE_TURN_OUTPUT_CEILING.bytes) {
      this.fail(new ClaudeCodeOutputOverflowError());
      return;
    }
    this.#bytes += size;
    this.#queue.push(output);
    this.#sizes.push(size);
  }

  /** Complete every open item with the terminal status of this exit path. */
  /** Teardown: every item still open gets the status `outcome` decides for it. */
  settleOpenItems(outcome: (itemId: string) => 'completed' | 'failed' | 'canceled'): void {
    for (const snapshot of [...this.#open.values()]) {
      this.item('item.completed', { ...snapshot, status: outcome(snapshot.itemId) } as ClaudeCodeItemDraft);
    }
  }

  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#wake();
  }

  fail(error: unknown): void {
    if (this.#ended) return;
    this.#failure = error;
    this.#ended = true;
    this.#wake();
  }

  #wake(): void {
    const waiter = this.#waiter;
    if (!waiter || this.#queue.length > 0) return;
    this.#waiter = undefined;
    if (this.#failure !== undefined) {
      const failure = this.#failure;
      this.#failure = undefined;
      waiter(Promise.reject(failure) as never);
    } else {
      waiter({ value: undefined, done: true });
    }
  }

  next(): Promise<IteratorResult<AgentProviderOutput>> {
    const output = this.#queue.shift();
    if (output) {
      this.#bytes -= this.#sizes.shift()!;
      this.onRead();
      return Promise.resolve({ value: output, done: false });
    }
    if (this.#ended) {
      if (this.#failure !== undefined) {
        const failure = this.#failure;
        this.#failure = undefined;
        return Promise.reject(failure);
      }
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise<IteratorResult<AgentProviderOutput>>((resolve, reject) => {
      this.#waiter = (result) => {
        if (result instanceof Promise) result.then(resolve, reject);
        else resolve(result);
      };
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentProviderOutput> {
    return { next: () => this.next() };
  }
}
