import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { ProviderTurnNotStartedError } from '@agen-ai/provider-kit';

import { waitForCodexCaller, type CodexCallWaiters } from '../client/joinedCall.js';

/** The public projection can have queued output even when the native reader is no longer attached. */
export const CODEX_OUTPUT_CAN_PUBLISH = Symbol('Codex output can publish');

/** The application can leave its reader while close still owns every accepted native frame. */
export function createCodexCloseableOutput(
  source: AsyncGenerator<AgentProviderOutput>,
  waiters: CodexCallWaiters,
  signal: AbortSignal,
  abortPull: () => void,
  admitted: () => boolean,
  releaseUnread: () => void,
) {
  let started = false;
  let finished = false;
  let pending = 0;
  let draining: Promise<void> | undefined;
  let departure: Promise<void> | undefined;
  const saved: AgentProviderOutput[] = [];
  let failure: { error: unknown } | undefined;

  async function collect(): Promise<void> {
    try {
      for (;;) {
        const step = await source.next();
        if (step.done) return;
        if (!signal.aborted) saved.push(step.value);
      }
    } catch (error) {
      failure = { error };
    }
  }

  const onAbort = () => {
    saved.length = 0;
    draining ??= collect();
  };

  const callerAborted = (): never => {
    if (!admitted()) throw new ProviderTurnNotStartedError('canceled', { cause: signal.reason });
    throw signal.reason instanceof Error ? signal.reason : new DOMException('The Codex turn reader was aborted.', 'AbortError');
  };
  const reader = (async function* (): AsyncGenerator<AgentProviderOutput> {
    started = true;
    const leave = waiters.join(signal);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (draining === undefined) {
        const step = await waitForCodexCaller(source.next(), signal, callerAborted);
        if (signal.aborted) callerAborted();
        if (step.done) return;
        yield step.value;
      }
      await waitForCodexCaller(draining, signal, callerAborted);
      for (const value of saved) {
        if (signal.aborted) callerAborted();
        yield value;
      }
      if (failure) throw failure.error;
    } finally {
      leave();
      signal.removeEventListener('abort', onAbort);
      finished = true;
      if (draining === undefined) await source.return(undefined);
      else saved.length = 0;
    }
  })();

  const done: IteratorReturnResult<undefined> = { done: true, value: undefined };
  function leave(): void {
    if (departure !== undefined) return;
    if (!started) releaseUnread();
    if (pending > 0) abortPull();
    departure = reader.return(undefined).then(() => undefined, () => undefined);
  }

  // Use the same iterable protocol as native generators so the publication boundary can preserve its warnings.
  class TurnOutputs implements AsyncIterable<AgentProviderOutput> {
    [Symbol.asyncIterator](): AsyncIterator<AgentProviderOutput> & { [CODEX_OUTPUT_CAN_PUBLISH](): boolean } {
      return {
        [CODEX_OUTPUT_CAN_PUBLISH]: () => departure === undefined && !signal.aborted,
        next() {
          if (departure !== undefined) return Promise.resolve(done);
          pending++;
          return reader.next().finally(() => { pending--; });
        },
        return() {
          leave();
          return Promise.resolve(done);
        },
        async throw(error: unknown) {
          leave();
          throw error;
        },
      };
    }
  }

  return {
    outputs: new TurnOutputs(),
    drain() {
      if (draining !== undefined) return draining;
      if (departure !== undefined) return departure;
      if (started && !finished) return draining = collect();
      return undefined;
    },
  };
}
