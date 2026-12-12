// ------------------------------------------------------------------------------------------------
//                providerExecutionReader.ts - The sole reader across a request suspension
// ------------------------------------------------------------------------------------------------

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
