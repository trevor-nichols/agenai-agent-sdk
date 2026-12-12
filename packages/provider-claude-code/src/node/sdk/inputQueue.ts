// ------------------------------------------------------------------------------------------------
//                inputQueue.ts - Streaming-input iterable for one Claude Code query
// ------------------------------------------------------------------------------------------------

import type { ClaudeCodeUserMessage } from './contracts.js';

/** One query carries many user turns; the provider pushes each prompt and steering message here. */
export class ClaudeCodeInputQueue implements AsyncIterable<ClaudeCodeUserMessage> {
  readonly #items: ClaudeCodeUserMessage[] = [];
  #waiter: ((result: IteratorResult<ClaudeCodeUserMessage>) => void) | undefined;
  #closed = false;

  get closed(): boolean {
    return this.#closed;
  }

  push(message: ClaudeCodeUserMessage): void {
    if (this.#closed) throw new Error('The Claude Code input stream is closed.');
    const waiter = this.#waiter;
    if (waiter) {
      this.#waiter = undefined;
      waiter({ value: message, done: false });
    } else {
      this.#items.push(message);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#items.length = 0;
    const waiter = this.#waiter;
    this.#waiter = undefined;
    waiter?.({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<ClaudeCodeUserMessage> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.#waiter = resolve; });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
