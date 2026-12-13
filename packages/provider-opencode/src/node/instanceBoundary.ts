// ------------------------------------------------------------------------------------------------
//                instanceBoundary.ts - What an OpenCode instance returns leaves through its credential guard - agent runtime
// ------------------------------------------------------------------------------------------------

import { parseAgentEnvironmentSnapshot } from '@agen-ai/agent-protocol';
import { AgentEnvironmentSnapshotSchema } from '@agen-ai/agent-protocol/zod';
import type { MaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import { guardProtocolValue } from './credentialFields.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { openCodeCallerWait } from './joinedCalls.js';

/** A snapshot whose replaced text no longer fits the protocol's bounds: refused, content-free, rather than cut. */
export class OpenCodeEnvironmentPublicationError extends Error {
  readonly reasonCode = 'opencode_environment_unpublishable';
  constructor() {
    super('OpenCode\'s environment could not be published within the protocol\'s bounds.');
    this.name = 'OpenCodeEnvironmentPublicationError';
  }
}

type Callable = (...args: unknown[]) => unknown;

/** Failures the provider wrote whole, with no native text a refresh in flight could still have to replace. */
const CONTENT_FREE = new WeakSet<object>();
/** `failure`, marked as carrying no native text: it leaves the instance at once, never waiting for a refresh (close's deadline). */
export function openCodeContentFreeFailure<T extends Error>(failure: T): T {
  CONTENT_FREE.add(failure);
  return failure;
}
/** Failures a deadline bounds (close's): their wait for a refresh in flight ends at it. */
const BOUNDED = new WeakMap<object, AbortSignal>();
/** `failure`, whose wait at the boundary for a refresh in flight ends at `deadline`, so nothing outside close's deadline waits. */
export function openCodeDeadlineFailure<T>(failure: T, deadline: AbortSignal): T {
  if (failure instanceof Error && !CONTENT_FREE.has(failure)) BOUNDED.set(failure, deadline);
  return failure;
}
/** What a bounded failure leaves as at its deadline, the refresh still running: its class and codes, its message and native details withheld. */
function withheld(failure: Error): Error {
  for (const key of Reflect.ownKeys(failure)) if (!ERROR_CODES.has(key)) Reflect.deleteProperty(failure, key);
  Object.defineProperty(failure, 'message', { value: 'OpenCode failed; its details are withheld until the credentials they may carry are known.',
    writable: true, configurable: true });
  CONTENT_FREE.add(failure);
  return failure;
}

const DEPTH_MAX = 32;
/** An error's class name and the codes the runtime and the application branch on (`owed`: the writes a cleanup still owes): never rewritten. */
const ERROR_CODES = new Set<PropertyKey>(['name', 'code', 'reasonCode', 'owed']);
const isPlain = (value: object) => [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null);
const isThenable = (value: object): value is PromiseLike<unknown> => typeof (value as { then?: unknown }).then === 'function';
const isAsyncIterable = (value: object): value is AsyncIterable<unknown> =>
  typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function';
const isPort = (value: unknown): value is object => value !== null && typeof value === 'object' && !Array.isArray(value) && !isThenable(value)
  && Reflect.ownKeys(value).some((key) => typeof Object.getOwnPropertyDescriptor(value, key)?.value === 'function');

/**
 * The one boundary an instance's ports return through: every callable reachable from the instance (the adapter, each
 * session, turn, request, control and operation, logins, sign-out, quota, environment, configuration and readiness),
 * each promise and stream they return, and everything they throw. A thrown error keeps its class, identity, codes and
 * fields, with the instance's credentials replaced in every other string it carries, its cause and inner errors included; an
 * environment snapshot is replaced whole. Data the ports return otherwise passes as it is: each is published where it is
 * built (outputs, catalogs, readiness, quota, authentication state), and only waits here for a refresh in flight.
 * `handOver` decides what of a value its caller receives as the caller's wait ends with it, never before: none, and a
 * stream goes on to its next value; a promise's value is always handed over.
 */
export function guardOpenCodeInstance(instance: MaterializedAgentProviderInstance, credentials: OpenCodeCredentialGuard,
  republish: (value: unknown, name: string) => unknown = (value) => value, publishes: (value: unknown) => boolean = () => true,
  handOver: (value: unknown) => readonly unknown[] = (value) => [value]): MaterializedAgentProviderInstance {
  function data(value: unknown, seen: Set<object>, depth: number): unknown {
    if (typeof value === 'string') return credentials.guard(value).text;
    if (value instanceof Error) return error(value, seen);
    if (value === null || typeof value !== 'object' || depth > DEPTH_MAX || seen.has(value)) return value;
    seen.add(value);
    if (Array.isArray(value)) {
      const next = value.map((entry) => data(entry, seen, depth + 1));
      return next.some((entry, index) => entry !== value[index]) ? next : value;
    }
    if (!isPlain(value)) return value;
    const original = Object.entries(value);
    const entries = original.map(([key, entry]) => [key, data(entry, seen, depth + 1)] as const);
    return entries.some(([key, entry], index) => key !== original[index]![0] || entry !== original[index]![1]) ? Object.fromEntries(entries) : value;
  }

  function error(failure: unknown, seen = new Set<object>()): unknown {
    if (!(failure instanceof Error)) return data(failure, seen, 0);
    if (seen.has(failure)) return failure;
    seen.add(failure);
    try {
      if (typeof failure.stack === 'string' && credentials.contains(failure.stack)) failure.stack = credentials.guard(failure.stack).text;
    } catch {
      Reflect.deleteProperty(failure, 'stack');
    }
    for (const key of Reflect.ownKeys(failure)) {
      const descriptor = key === 'stack' || ERROR_CODES.has(key) ? undefined : Object.getOwnPropertyDescriptor(failure, key);
      if (!descriptor || !('value' in descriptor)) continue;
      const next = data(descriptor.value, seen, 1);
      if (next === descriptor.value) continue;
      if (descriptor.writable || descriptor.configurable) Object.defineProperty(failure, key, { ...descriptor, value: next });
      else return new Error('An OpenCode failure carried a credential the provider could not replace.');
    }
    return failure;
  }

  function snapshot(value: unknown): unknown {
    if (!credentials.containsValue(value)) return value;
    try {
      return parseAgentEnvironmentSnapshot(guardProtocolValue(credentials, value, AgentEnvironmentSnapshotSchema));
    } catch {
      throw new OpenCodeEnvironmentPublicationError();
    }
  }

  /**
   * What a promise or stream step settled with, after any refresh of the credential set in flight, published again
   * (`republish`) when the set grew since it was published: its fitted text rechecked by position with the set known now.
   */
  function afterRefresh<T>(settled: () => T, again: (value: T) => T = (value) => value): T | Promise<T> {
    const refresh = credentials.refreshed();
    return refresh ? refresh.then(() => again(settled())) : again(settled());
  }

  /**
   * A failure leaving: at once if content-free; else after any refresh in flight, guarded. One a deadline bounds waits no
   * later than it, for every refresh found in flight as it leaves, one started after its failure arrived included: past
   * it, a refresh still running, it leaves withheld (`withheld`), the refresh going on unobserved.
   */
  function failed(failure: unknown): Promise<never> {
    if (failure instanceof Error && CONTENT_FREE.has(failure)) return Promise.reject(failure);
    const deadline = failure instanceof Error ? BOUNDED.get(failure) : undefined;
    if (!deadline) return Promise.resolve().then(() => afterRefresh((): never => { throw error(failure); }));
    return new Promise<never>((_, reject) => {
      // Decided where it waits, so no refresh starts between the decision and the wait.
      const leave = () => {
        const refresh = credentials.refreshed();
        if (!refresh) return reject(error(failure));
        if (deadline.aborted) return reject(withheld(failure as Error));
        const cut = () => reject(withheld(failure as Error));
        deadline.addEventListener('abort', cut, { once: true });
        const next = () => {
          deadline.removeEventListener('abort', cut);
          if (!deadline.aborted) leave();
        };
        void refresh.then(next, next);
      };
      queueMicrotask(leave);
    });
  }

  /**
   * A stream's reader. Its `return()` and `throw()` withdraw every pull still waiting here (for a refresh in flight, or
   * for the source): each settles as done and hands nothing over, and so does every pull after.
   */
  function iterator(source: AsyncIterator<unknown>, signal?: AbortSignal): AsyncIterableIterator<unknown> {
    const withdrawal = new AbortController();
    const finished: IteratorResult<unknown> = Object.freeze({ done: true, value: undefined });
    const step = (next: () => Promise<IteratorResult<unknown>>, pull = true): Promise<IteratorResult<unknown>> => {
      const withdrawn = pull ? withdrawal.signal : undefined;
      const work = next().then((result) => afterRefresh(() => result, (step) =>
        (step.done ? step : { ...step, value: republish(step.value, 'next') })), failed);
      const kept = openCodeCallerWait(work, withdrawn, () => finished);
      return openCodeCallerWait(kept, signal, () => { throw error(signal?.reason); }).then((result) => {
        if (result.done) return result;
        if (withdrawn?.aborted) return finished;
        const handed = handOver(result.value);
        return handed.length > 0 ? { ...result, value: handed[0] } : step(() => source.next());
      });
    };
    return {
      next: (...args: [] | [unknown]) => (withdrawal.signal.aborted ? Promise.resolve(finished) : step(() => source.next(...args))),
      return: async (value?: unknown) => {
        withdrawal.abort();
        return source.return ? source.return(value) : { done: true, value };
      },
      // Its own call is no pull it withdraws: it settles as the source's throw does.
      throw: (failure?: unknown) => {
        withdrawal.abort();
        return step(async () => { if (source.throw) return source.throw(failure); throw failure; }, false);
      },
      [Symbol.asyncIterator]() { return this; },
    };
  }

  const iterable = (source: AsyncIterable<unknown> & Partial<AsyncIterator<unknown>>, signal?: AbortSignal): AsyncIterable<unknown> =>
    typeof source.next === 'function' ? iterator(source as AsyncIterator<unknown>, signal)
      : { [Symbol.asyncIterator]: () => iterator(source[Symbol.asyncIterator](), signal) };

  /** A member's value: a callable or stream covered, a port object walked, data as it is. */
  function member(value: unknown, name: string, signal?: AbortSignal): unknown {
    if (typeof value === 'function') return callable(value as Callable, undefined, name);
    if (value === null || typeof value !== 'object' || Array.isArray(value) || isThenable(value)) return value;
    if (isAsyncIterable(value)) return iterable(value, signal);
    return isPlain(value) ? object(value, signal) : value;
  }

  /**
   * A promise's value. What carries published provider text (`publishes`: an output, a catalog, readiness) waits for any
   * refresh in flight and is published again (`republish`); a port (a session, a turn) and a receipt carry none and are
   * handed back at once, so native work through them never waits. A failure waits, then leaves guarded.
   */
  function returned(value: unknown, name: string, signal?: AbortSignal): unknown {
    if (value !== null && typeof value === 'object' && isThenable(value)) {
      const handed = (settled: unknown) => handOver(settled)[0];
      return Promise.resolve(value).then((settled) => {
        if (isPort(settled) || !publishes(settled)) return returned(handed(settled), name, signal);
        const work = afterRefresh(() => returned(settled, name, signal), (again) => republish(again, name));
        return openCodeCallerWait(Promise.resolve(work), signal, () => { throw error(signal?.reason); }).then(handed);
      }, (failure: unknown) => openCodeCallerWait(failed(failure), signal, () => { throw error(signal?.reason); }));
    }
    return name === 'readEnvironment' ? snapshot(value) : member(value, name, signal);
  }

  function callable(fn: Callable, self: unknown, name: string): Callable {
    return function guarded(...args: unknown[]) {
      let value: unknown;
      try { value = fn.apply(self, args); } catch (failure) { throw error(failure); }
      const signal = (args[0] as { signal?: unknown } | undefined)?.signal;
      // A close can join a shared cleanup even when called with a signal that was already aborted.
      const caller = signal instanceof AbortSignal && (name !== 'close' || !signal.aborted) ? signal : undefined;
      return returned(value, name, caller);
    };
  }

  /** A port object: its callables and nested ports covered, its data members as they are. */
  function object<T extends object>(value: T, signal?: AbortSignal): T {
    let changed = false;
    const descriptors = Reflect.ownKeys(value).map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!('value' in descriptor)) return [key, descriptor] as const;
      const entry: unknown = descriptor.value;
      const next = typeof entry === 'function' ? callable(entry as Callable, value, String(key)) : member(entry, String(key), signal);
      changed ||= next !== entry;
      return [key, { ...descriptor, value: next }] as const;
    });
    if (!changed) return value;
    const copy = Object.create(Object.getPrototypeOf(value) as object | null) as T;
    for (const [key, descriptor] of descriptors) Object.defineProperty(copy, key, descriptor);
    return Object.isFrozen(value) ? Object.freeze(copy) : copy;
  }

  return object(instance);
}
