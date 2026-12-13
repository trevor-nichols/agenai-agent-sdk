// ------------------------------------------------------------------------------------------------
//                turnPublication.ts - Ordered publication and finalization of visible turn items
// ------------------------------------------------------------------------------------------------

import { createAgentEventOutput, type AgentProviderOutput, type AgentProviderOutputObserver } from '@agen-ai/agent-runtime';
import type { AgentEvent } from '@agen-ai/agent-protocol';
import { GROK_BUILD_FAILURE_EXIT_WAIT_MS, GROK_BUILD_TURN_QUEUE_LIMITS } from './constants.js';
import { isGrokBuildEffortOmissionWarning } from './effortOmissions.js';
import { publishGrokBuildOutput } from './publication.js';
import { GrokBuildTurnExecutionError } from './turnErrors.js';

/** ACP handles the last readable frames before close. A pipe inherited by a tool has a bounded wait. */
export async function drainGrokBuildTurnTransport(closed: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, GROK_BUILD_FAILURE_EXIT_WAIT_MS); });
  await Promise.race([closed, limit]).finally(() => clearTimeout(timer));
}

export function createGrokBuildTurnPublication() {
  const prepared = new WeakMap<AgentProviderOutput, AgentProviderOutput>();
  const items = new Map<string, Extract<AgentEvent, { type: 'item.started' | 'item.updated' }>>();
  const requests = new Map<string, Extract<AgentEvent, { type: 'request.opened' }>>();
  const deferred: AgentProviderOutput[] = [];
  let deferredBytes = 0;

  function deliver(raw: AgentProviderOutput): AgentProviderOutput {
    const output = isGrokBuildEffortOmissionWarning(raw) ? raw : prepared.get(raw) ?? publishGrokBuildOutput(raw);
    if (output.kind !== 'event') return output;
    const { event } = output;
    switch (event.type) {
      case 'item.started': items.set(event.payload.itemId, event); break;
      case 'item.updated': if (items.has(event.payload.itemId)) items.set(event.payload.itemId, event); break;
      case 'item.completed': items.delete(event.payload.itemId); break;
      case 'request.opened': requests.set(event.payload.request.requestId, event); break;
      case 'request.unavailable': requests.delete(event.payload.requestId); break;
      case 'turn.state_changed': if (event.payload.state === 'running') requests.clear(); break;
    }
    return output;
  }

  function* closeOpen(status: 'failed' | 'canceled' = 'failed'): Iterable<AgentProviderOutput> {
    for (const event of requests.values()) {
      const { requestId } = event.payload.request;
      yield createAgentEventOutput({ ...event, type: 'request.unavailable',
        payload: { requestId, reason: 'withdrawn' } });
      requests.delete(requestId);
    }
    for (const event of items.values()) {
      yield createAgentEventOutput({ ...event, type: 'item.completed',
        payload: { ...event.payload, status } });
      items.delete(event.payload.itemId);
    }
  }

  return Object.freeze({
    // A request's complete artifact/subject/menu must be admissible before the native callback is offered.
    prepareRequest(outputs: readonly AgentProviderOutput[]) {
      for (const output of outputs) prepared.set(output, publishGrokBuildOutput(output));
    },
    forward(outputs: readonly AgentProviderOutput[], subject?: string): readonly AgentProviderOutput[] {
      const blocked = deferred.length ? 0 : outputs.findIndex((output) => output.kind === 'event'
        && output.event.type === 'item.completed' && output.event.payload.itemId === subject);
      if (blocked === -1) return outputs;
      const waiting = outputs.slice(blocked);
      deferredBytes += Buffer.byteLength(JSON.stringify(waiting));
      if (deferred.length + waiting.length > GROK_BUILD_TURN_QUEUE_LIMITS.maximumItems
        || deferredBytes > GROK_BUILD_TURN_QUEUE_LIMITS.maximumBytes) throw new GrokBuildTurnExecutionError('grok_build_turn_publication_oversized');
      deferred.push(...waiting);
      return outputs.slice(0, blocked);
    },
    release() {
      deferredBytes = 0;
      return deferred.splice(0);
    },
    observe(onOutput: AgentProviderOutputObserver | undefined) {
      return Object.freeze({
        async emit(output: AgentProviderOutput) { if (onOutput) await onOutput(deliver(output)); },
        async close(status?: 'failed' | 'canceled') {
          for (const output of closeOpen(status)) await onOutput?.(output);
        },
      });
    },
    async *stream(source: AsyncIterable<AgentProviderOutput>): AsyncIterable<AgentProviderOutput> {
      try {
        for await (const output of source) {
          if (output.kind === 'event' && output.event.type === 'turn.completed') {
            yield* closeOpen(output.event.payload.outcome === 'canceled' ? 'canceled' : 'failed');
          }
          yield deliver(output);
        }
        yield* closeOpen();
      } catch (error) {
        yield* closeOpen();
        throw error;
      }
    },
  });
}

export type GrokBuildTurnPublication = ReturnType<typeof createGrokBuildTurnPublication>;
