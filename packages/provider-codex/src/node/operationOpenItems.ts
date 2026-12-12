// ------------------------------------------------------------------------------------------------
//                operationOpenItems.ts - Items an operation's application saw start and not end, completed when the session stops - Dependencies: agent-runtime, mapperEvent
// ------------------------------------------------------------------------------------------------

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderOutputObserver } from '@agen-ai/agent-runtime';

import { callCodexApplication } from './applicationCallbacks.js';
import { createCodexRuntimeEvent } from './mapperEvent.js';
import type { CodexRuntimeMappingContext } from './mapperTypes.js';

type OpenItem = Readonly<{ event: Extract<AgentEvent, { type: 'item.started' | 'item.updated' }>; method: string }>;

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled']);

/**
 * Records what an operation hands its application. Once the session stops, no output reaches the application, so
 * each item it received as started and never saw end completes `canceled`, from the last snapshot it received.
 * When the operation's signal aborted first, because its caller left or because a validated session in front stopped
 * (and completed these itself), the completions follow the job that stopped the session: that session has then settled
 * the result the operation returned, before it refuses them.
 */
export function trackCodexOpenOperationItems(input: Readonly<{
  publish: AgentProviderOutputObserver;
  stopped: AbortSignal;
  signal: AbortSignal | undefined;
  context: () => CodexRuntimeMappingContext;
}>) {
  const open = new Map<string, OpenItem>();
  const complete = () => {
    const items = [...open.values()];
    open.clear();
    if (items.length === 0) return;
    const deliver = () => {
      for (const { event, method } of items) {
        const completion = createCodexRuntimeEvent(input.context(), method, {}, {
          type: 'item.completed',
          ...(event.providerRefs === undefined ? {} : { providerRefs: event.providerRefs }),
          payload: { ...event.payload, status: 'canceled' },
        });
        void (async () => callCodexApplication(() => input.publish(completion)))().catch(() => undefined);
      }
    };
    if (input.signal?.aborted) setImmediate(deliver);
    else deliver();
  };
  input.stopped.addEventListener('abort', complete, { once: true });
  return Object.freeze({
    /** The application is handed `output` now. */
    observe(output: AgentProviderOutput): void {
      if (output.kind !== 'event') return;
      const { event } = output;
      if (event.type !== 'item.started' && event.type !== 'item.updated' && event.type !== 'item.completed') return;
      if (event.type === 'item.completed' || TERMINAL_STATUSES.has(event.payload.status)) open.delete(event.payload.itemId);
      else open.set(event.payload.itemId, { event, method: output.evidence?.source ?? 'item/started' });
    },
    /** The operation ended, through Codex's terminal or its own flush. */
    release(): void {
      input.stopped.removeEventListener('abort', complete);
    },
  });
}
