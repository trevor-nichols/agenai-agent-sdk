// ------------------------------------------------------------------------------------------------
//                eventChannel.ts - The bridge from a turn's events to a stream consumer - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import type { AgentEvent } from "@agen-ai/agent-protocol";

import { isHostCleanup } from "./errors.js";

/** Hands each event to a stream consumer and resolves its push only when the consumer asks for the next one. */
export function createEventChannel() {
  let pull: ((result: IteratorResult<AgentEvent>) => void) | null = null;
  let offered: AgentEvent | null = null;
  let accepted: { resolve: () => void; reject: (error: unknown) => void } | null = null;
  let ended = false;
  let stopped = false;
  return Object.freeze({
    push(event: AgentEvent): Promise<void> {
      if (stopped) return Promise.reject(new Error("The stream consumer stopped reading."));
      return new Promise<void>((resolve, reject) => {
        accepted = { resolve, reject };
        if (pull !== null) {
          const consumer = pull;
          pull = null;
          consumer({ done: false, value: event });
        } else offered = event;
      });
    },
    next(): Promise<IteratorResult<AgentEvent>> {
      accepted?.resolve();
      accepted = null;
      if (offered !== null) {
        const event = offered;
        offered = null;
        return Promise.resolve({ done: false, value: event });
      }
      if (ended) return Promise.resolve({ done: true, value: undefined });
      return new Promise((resolve) => { pull = resolve; });
    },
    end() {
      ended = true;
      pull?.({ done: true, value: undefined });
      pull = null;
    },
    stop() {
      stopped = true;
      accepted?.reject(new Error("The stream consumer stopped reading."));
      accepted = null;
    },
  });
}

/**
 * A turn's events as an async iterable: `reserve` runs as iteration starts, `run` starts the turn with an `onEvent` that
 * waits for the consumer, and the iterable ends only once the turn settled, rethrowing its failure. A consumer that stops
 * early still receives a cleanup owner the turn left: its `return()` rejects with it.
 */
export function streamTurn(reserve: () => void, run: (onEvent: (event: AgentEvent) => Promise<void>) => Promise<unknown>): AsyncIterable<AgentEvent> {
  return (async function* () {
    reserve();
    const channel = createEventChannel();
    const settled = run((event) => channel.push(event)).finally(channel.end);
    settled.catch(() => undefined);
    try {
      for (let next = await channel.next(); !next.done; next = await channel.next()) yield next.value;
      await settled;
    } finally {
      channel.stop();
      const failure = await settled.then(() => undefined, (error: unknown) => error);
      if (isHostCleanup(failure)) throw failure;
    }
  })();
}
