// ------------------------------------------------------------------------------------------------
//                providerExecutionReader.ts - Reads a provider turn's outputs in test-sized steps - Dependencies: agent-runtime
// ------------------------------------------------------------------------------------------------

import { AssertionError } from 'node:assert/strict';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

const readers = new WeakMap<AsyncIterable<AgentProviderOutput>, AsyncIterator<AgentProviderOutput>>();

export function providerOutputIterator(outputs: AsyncIterable<AgentProviderOutput>): AsyncIterator<AgentProviderOutput> {
  const existing = readers.get(outputs);
  if (existing) return existing;
  const reader = outputs[Symbol.asyncIterator]();
  readers.set(outputs, reader);
  return reader;
}

/** Stop a test observation at human waiting without returning the execution's sole reader. */
export async function* readProviderOutputs(outputs: AsyncIterable<AgentProviderOutput>): AsyncGenerator<AgentProviderOutput> {
  const iterator = providerOutputIterator(outputs);
  for (;;) {
    const next = await iterator.next();
    if (next.done) return;
    yield next.value;
    if (next.value.kind === 'event' && next.value.event.type === 'turn.state_changed'
      && next.value.event.payload.state === 'waiting_for_request') return;
  }
}

function deadline(timeoutMs: number, message: () => string) {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AssertionError({ message: message() })), timeoutMs);
  });
  return { expired, restart: () => { timer?.refresh(); }, clear: () => clearTimeout(timer) };
}

/** Subscribes to a fixture's acknowledgements, each a sign the work it drives is still moving; returns the unsubscription. */
export type FixtureAcknowledgements = (acknowledged: () => void) => () => void;

/**
 * Awaits `work`, failing instead of hanging when it has not settled within `timeoutMs`; given the fixture's
 * `acknowledgements`, within `timeoutMs` of the last one, so only a fixture that stopped answering fails it.
 */
export async function settleWithin<T>(
  work: T | PromiseLike<T>,
  expected: string,
  timeoutMs = 5_000,
  acknowledgements?: FixtureAcknowledgements,
): Promise<Awaited<T>> {
  const limit = deadline(timeoutMs, () => acknowledgements
    ? `Expected ${expected} within ${timeoutMs} ms of the fixture's last acknowledgement.`
    : `Expected ${expected} within ${timeoutMs} ms.`);
  const unsubscribe = acknowledgements?.(limit.restart);
  try {
    return await Promise.race([Promise.resolve(work), limit.expired]);
  } finally {
    unsubscribe?.();
    limit.clear();
  }
}

/** Checks `condition` once per event-loop turn until it holds; after `timeoutMs` it fails and stops checking. */
export async function waitUntil(condition: () => boolean, expected: string | (() => string), timeoutMs = 5_000): Promise<void> {
  const giveUp = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= giveUp) {
      throw new AssertionError({ message: `Expected ${typeof expected === 'string' ? expected : expected()} within ${timeoutMs} ms.` });
    }
    await new Promise<void>(setImmediate);
  }
}

/** `read()` once it holds anything, or after `budgetMs` without; the caller asserts the exact result, so absence fails an assertion. */
export async function collectedWithin<Value>(read: () => readonly Value[], budgetMs = 2_000): Promise<readonly Value[]> {
  const giveUp = Date.now() + budgetMs;
  while (read().length === 0 && Date.now() < giveUp) await new Promise<void>(setImmediate);
  return read();
}

/** After a turn's terminal event its outputs end, which releases the session for its next execution. */
export async function readOutputsEnd(outputs: AsyncIterable<AgentProviderOutput>, timeoutMs = 5_000): Promise<void> {
  const next = await settleWithin(providerOutputIterator(outputs).next(), "the turn's outputs to end", timeoutMs);
  if (!next.done) throw new AssertionError({ message: `Expected the turn's outputs to end; got ${next.value.kind} output.` });
}

/**
 * Reads events, without usage observations, through the first one `stop` matches. Ending or going quiet
 * first fails with the events seen, so a script the provider never finishes fails instead of hanging.
 */
export async function readEventsUntil(
  outputs: AsyncIterable<AgentProviderOutput>,
  stop: (event: AgentEvent) => boolean,
  expected: string,
  timeoutMs = 5_000,
): Promise<AgentEvent[]> {
  const iterator = providerOutputIterator(outputs);
  const events: AgentEvent[] = [];
  const seen = () => JSON.stringify(events.map((event) => event.type));
  const limit = deadline(timeoutMs, () => `Expected ${expected} within ${timeoutMs} ms; saw ${seen()}.`);
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), limit.expired]);
      if (next.done) throw new AssertionError({ message: `Expected ${expected}; the turn's outputs ended after ${seen()}.` });
      if (next.value.kind !== 'event' || next.value.event.type === 'usage.observed') continue;
      events.push(next.value.event);
      if (stop(next.value.event)) return events;
    }
  } finally {
    limit.clear();
  }
}
