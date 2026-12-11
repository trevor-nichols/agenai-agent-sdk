import type { AgentProviderOperationResult, AgentProviderOutput } from '@agen-ai/agent-runtime';

import { waitForClaudeCodeCaller } from '../session/callerWait.js';
import type { ClaudeCodeLoginResult } from './loginFlow.js';

const end = { done: true, value: undefined } as const;
const accepted = { status: 'accepted' } as const;
const completed = Object.freeze({ status: 'completed' } as const);
const canceled = Object.freeze({ status: 'canceled' } as const);

/** What a cancel returns for an attempt that ended with `terminal`: an expired attempt counts as canceled. */
export function claudeCodeLoginCancelResult(terminal: ClaudeCodeLoginResult): AgentProviderOperationResult {
  if (terminal.status === 'completed') return completed;
  if (terminal.status === 'failed') return { status: 'failed', error: terminal.error };
  return canceled;
}

/** A cancel of an attempt that already ended: its `outcome`, or `accepted` when the caller's own signal ends its wait first. */
export async function cancelEndedClaudeCodeLogin(outcome: AgentProviderOperationResult, signal?: AbortSignal): Promise<AgentProviderOperationResult> {
  signal?.throwIfAborted();
  return waitForClaudeCodeCaller(Promise.resolve(outcome), signal, () => accepted);
}

/**
 * The terminal outcome reaches a reader still holding the iterable once, or one late report once no reader is left to receive it. A
 * cancel caller still waiting gets the outcome as the cancel's own result, which is never the reader's receipt. An unread iterable
 * still owns its reader slot.
 */
export function createClaudeCodeLoginDelivery(input: {
  readonly signal?: AbortSignal;
  readonly instance: AbortSignal;
  readonly run: (signal: AbortSignal, prompt: (output: AgentProviderOutput) => void) => Promise<ClaudeCodeLoginResult>;
  readonly publish: (result: ClaudeCodeLoginResult) => AgentProviderOutput;
  readonly report: (result: ClaudeCodeLoginResult) => void;
  readonly failed: () => ClaudeCodeLoginResult;
}) {
  const lifetime = new AbortController();
  const readerStopped = new AbortController();
  const ready = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<ClaudeCodeLoginResult>();
  let started = false;
  let reader = true;
  let delivered = false;
  let result: ClaudeCodeLoginResult | undefined;
  let prompt: AgentProviderOutput | undefined;

  function reportIfUnclaimed() {
    if (!result || reader || delivered) return;
    delivered = true;
    input.report(result);
  }

  function settle(outcome: ClaudeCodeLoginResult) {
    if (result) return;
    result = outcome;
    finished.resolve(outcome);
    ready.resolve();
    input.instance.removeEventListener('abort', dispose);
    reportIfUnclaimed();
  }

  function stop(reason?: unknown) {
    if (result || lifetime.signal.aborted) return;
    prompt = undefined;
    lifetime.abort(reason);
    ready.resolve();
    if (!started) settle({ status: 'canceled' });
  }

  function depart() {
    if (!reader) return;
    reader = false;
    readerStopped.abort();
    prompt = undefined;
    input.signal?.removeEventListener('abort', depart);
    stop(input.signal?.reason);
    reportIfUnclaimed();
  }

  const dispose = () => stop(input.instance.reason);
  if (input.instance.aborted) dispose();
  else input.instance.addEventListener('abort', dispose, { once: true });
  if (input.signal?.aborted) depart();
  else input.signal?.addEventListener('abort', depart, { once: true });

  const iterator: AsyncIterator<AgentProviderOutput> = {
    async next() {
      if (!reader) return end;
      if (!started && !result) {
        started = true;
        void input.run(lifetime.signal, (output) => {
          if (!lifetime.signal.aborted && reader) { prompt = output; ready.resolve(); }
        }).then(settle, () => settle(lifetime.signal.aborted ? { status: 'canceled' } : input.failed()));
      }
      await waitForClaudeCodeCaller(ready.promise, readerStopped.signal, () => undefined);
      if (!reader) return end;
      if (prompt) {
        const value = prompt;
        prompt = undefined;
        return { done: false, value };
      }
      const terminal = await waitForClaudeCodeCaller(finished.promise, readerStopped.signal, () => undefined);
      if (!reader || !terminal) return end;
      const value = input.publish(terminal);
      delivered = true;
      depart();
      return { done: false, value };
    },
    async return() { depart(); return end; },
    async throw(error: unknown) { depart(); throw error; },
  };

  return {
    outputs: { [Symbol.asyncIterator]: () => iterator },
    finished: finished.promise,
    async cancel(signal?: AbortSignal): Promise<AgentProviderOperationResult> {
      signal?.throwIfAborted();
      stop();
      const terminal = await waitForClaudeCodeCaller(finished.promise, signal, () => undefined);
      return terminal ? claudeCodeLoginCancelResult(terminal) : accepted;
    },
  };
}
