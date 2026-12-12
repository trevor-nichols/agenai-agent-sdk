// ------------------------------------------------------------------------------------------------
//                sessionStop.ts - Work the session's stop refused or cut short, told as that stop wherever it is raised (item 7)
// ------------------------------------------------------------------------------------------------

/** The session's stop as the application is told it, one code whichever step refused the work. */
export const OPENCODE_SESSION_STOPPED = 'opencode_provider_session_closed';

/** What the steps a stop reaches refuse with: a closed gate, a disposed runtime or adapter, an aborted start or turn. */
const STOP_CODES = new Set([OPENCODE_SESSION_STOPPED, 'opencode_session_closed', 'opencode_adapter_disposed', 'opencode_instance_disposed',
  'opencode_server_start_aborted', 'opencode_turn_canceled']);

/**
 * Whether `error`, or a failure it carries, is what a stop makes of work it reaches: an abort, a closed gate, an exchange
 * canceled or left without an answer as its server stopped, or a server gone. Told as the stop only once the session's
 * stop began: until then each is its own (a turn's own cancel, a lost connection).
 */
export function openCodeStopCaused(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || depth > 8) return false;
  const { reasonCode, category, kind, diagnostics } = error as { reasonCode?: unknown; category?: unknown; kind?: unknown; diagnostics?: { status?: unknown } };
  if (error.name === 'AbortError' || error.name === 'OpenCodeServerGoneError' || (typeof reasonCode === 'string' && STOP_CODES.has(reasonCode))) return true;
  if (error.name === 'OpenCodeTransportError' && (category === 'canceled' || (category === 'unavailable' && diagnostics?.status === undefined))) return true;
  if (error.name === 'BoundedAsyncQueueError' && (kind === 'aborted' || kind === 'closed')) return true;
  const inner = error instanceof AggregateError ? error.errors : [];
  return [error.cause, ...inner].some((cause) => openCodeStopCaused(cause, depth + 1));
}

type Stopping = (error: unknown) => unknown;
const isPlain = (value: object) => [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null);

/** An output stream whose failure passes through `stopping`. */
function stream<T>(source: AsyncIterator<T>, stopping: Stopping): AsyncIterableIterator<T> {
  const step = (next: () => Promise<IteratorResult<T>>) => next().catch((error: unknown) => { throw stopping(error); });
  return {
    next: (...args: [] | [unknown]) => step(() => source.next(...args)),
    return: (value?: unknown) => step(async () => (source.return ? source.return(value) : { done: true, value: value as T })),
    throw: (failure?: unknown) => step(async () => { if (source.throw) return source.throw(failure); throw failure; }),
    [Symbol.asyncIterator]() { return this; },
  };
}

/**
 * `value` with every failure of its calls, of the promises they return and of the output streams they hand back passed
 * through `stopping`: a session's ports and what they return (a turn's execution, its outputs), but `skip`'s members.
 */
export function tellOpenCodeSessionStop<T>(value: T, stopping: Stopping, skip: ReadonlySet<string> = new Set()): T {
  if (typeof value === 'function') {
    const fn = value as unknown as (...args: unknown[]) => unknown;
    return function told(this: unknown, ...args: unknown[]) {
      let result: unknown;
      try { result = fn.apply(this, args); } catch (error) { throw stopping(error); }
      if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
        return Promise.resolve(result).then((settled) => tellOpenCodeSessionStop(settled, stopping), (error: unknown) => { throw stopping(error); });
      }
      return tellOpenCodeSessionStop(result, stopping);
    } as unknown as T;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  if (typeof (value as { next?: unknown }).next === 'function' && Symbol.asyncIterator in value) return stream(value as unknown as AsyncIterator<unknown>, stopping) as T;
  if (!isPlain(value) || !Object.values(value).some((member) => typeof member === 'function' || (member !== null && typeof member === 'object'))) return value;
  const told = Object.fromEntries(Object.entries(value).map(([key, member]) => [key, skip.has(key) ? member : tellOpenCodeSessionStop(member, stopping)]));
  return (Object.isFrozen(value) ? Object.freeze(told) : told) as T;
}
