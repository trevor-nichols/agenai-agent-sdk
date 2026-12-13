// ------------------------------------------------------------------------------------------------
//                readBudget.ts - One budget for every read an opening or probe makes (item 6) - Dependencies: transport
// ------------------------------------------------------------------------------------------------

import { OpenCodeTransportError, type OpenCodeHttpClient, type OpenCodeRequest } from './transport/client.js';

/** OpenCode's request timeout, counted once from when an opening's first read is sent, and shared by every read in it. */
export interface OpenCodeReadBudget {
  readonly remainingMs: () => number;
}

export function createOpenCodeReadBudget(totalMs: number): OpenCodeReadBudget {
  const deadline = performance.now() + totalMs;
  return Object.freeze({ remainingMs: () => Math.max(0, deadline - performance.now()) });
}

/** `client`, each request it sends bounded by what is left of `budget`; once it is spent nothing more is sent. */
export function openCodeBudgetedClient(client: Pick<OpenCodeHttpClient, 'request'>, budget: OpenCodeReadBudget): Pick<OpenCodeHttpClient, 'request'> {
  return Object.freeze({
    request<T>(request: OpenCodeRequest): Promise<T | undefined> {
      const remaining = Math.floor(budget.remainingMs());
      if (remaining <= 0) return Promise.reject(new OpenCodeTransportError('timeout', request.operation));
      return client.request<T>({ ...request, timeoutMs: Math.min(remaining, request.timeoutMs ?? remaining) });
    },
  });
}

/** What ends a read that is not a request (a file): `signal`, or `budget` spent. Its timer is the caller's to `dispose`. */
export function openCodeBudgetSignal(budget: OpenCodeReadBudget, signal?: AbortSignal): Readonly<{ signal: AbortSignal; dispose: () => void }> {
  const spent = new AbortController();
  const timer = setTimeout(() => spent.abort(), budget.remainingMs());
  timer.unref();
  return Object.freeze({ signal: signal ? AbortSignal.any([signal, spent.signal]) : spent.signal, dispose: () => clearTimeout(timer) });
}
