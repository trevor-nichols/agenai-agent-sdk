// ------------------------------------------------------------------------------------------------
//                closeConformance.ts - A close beside a held turn settles without the iterator's return()
// ------------------------------------------------------------------------------------------------

import { parseAgentRequestResolutionFor, type AgentRequest, type AgentRequestResolution, type AgentSessionConfiguration, type AgentSessionId } from "@agen-ai/agent-protocol";

import type { AgentProviderDriver } from "../providerDriver.js";
import type { AgentProviderSession, AgentProviderStartTurnInput, AgentValidatedProviderAdapter } from "../sessions.js";
import { requireCheck } from "./conformanceError.js";

/** How long past a deadline a check keeps waiting before it stops: timers only bound waits, timestamps decide. */
const WAIT_GRACE_MS = 1_000;
/** How many outputs the check reads after `turn.started` looking for a pull the provider holds or an opened request. */
const PULL_LIMIT = 64;
const macrotask = () => new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), 0); });

/** A native operation the close check watches beneath the runtime. */
export type NativeOperationKind = "pull" | "steering" | "interruption" | "request_resolution";

/** What a passing `close_beside_turn` saw: the native operations still in flight when the close was dispatched, in entry order. */
export interface CloseBesideTurnObservation {
  readonly pendingAtClose: readonly NativeOperationKind[];
}

/** Settles with `work`'s outcome, or `fallback` once `timeoutMs` passes; the timer is cleared either way. */
async function within<Value, Fallback>(work: Promise<Value>, timeoutMs: number, fallback: Fallback): Promise<Value | Fallback> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<Fallback>((resolve) => { timer = setTimeout(() => resolve(fallback), timeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A provider object with some members replaced: every other read reaches the object itself, its methods and getters run
 * with the object as receiver, so a class-based provider keeps its prototype members and private state. The view keeps
 * the object's own keys and prototype; it stands over a blank shadow, so a frozen object's members can be replaced too.
 */
function forwarding<Target extends object>(target: Target, overrides: Partial<Target>): Target {
  const read = (key: PropertyKey): unknown => {
    if (Object.hasOwn(overrides, key)) return (overrides as Record<PropertyKey, unknown>)[key];
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  return new Proxy(Object.create(null) as Target, {
    get: (_, key) => read(key),
    has: (_, key) => Object.hasOwn(overrides, key) || Reflect.has(target, key),
    ownKeys: () => Reflect.ownKeys(target),
    getOwnPropertyDescriptor: (_, key) => {
      const own = Reflect.getOwnPropertyDescriptor(target, key);
      return own === undefined ? undefined : { configurable: true, enumerable: own.enumerable ?? true, writable: false, value: read(key) };
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(target),
  });
}

/**
 * Watches one session's provider calls beneath the runtime, on `clock`: when the provider's own close settles, and when each
 * native pull and turn operation (steering, interruption, request resolutions) in flight settles.
 */
export function observeNativeClose(sessionId: AgentSessionId, clock: () => number) {
  const closed = Promise.withResolvers<number>();
  const pending = new Map<Promise<number>, NativeOperationKind>();
  const track = <Value>(kind: NativeOperationKind, work: Value | Promise<Value>): Promise<Value> => {
    const tracked = Promise.resolve(work);
    const settledAt = tracked.then(() => clock(), () => clock());
    pending.set(settledAt, kind);
    void settledAt.then(() => pending.delete(settledAt));
    return tracked;
  };
  const observed = (session: AgentProviderSession): AgentProviderSession => {
    const { steering, interruption } = session;
    return forwarding(session, {
      ...(steering.kind !== "supported" ? {} : { steering: forwarding(steering, { steerTurn: (input) => track("steering", steering.steerTurn(input)) }) }),
      ...(interruption.kind !== "supported" ? {} : {
        interruption: forwarding(interruption, { interruptTurn: (input) => track("interruption", interruption.interruptTurn(input)) }) }),
      startTurn(input) {
        const execution = session.startTurn(input);
        const outputs = execution.outputs;
        return forwarding(execution, { resolveRequest: (resolution) => track("request_resolution", execution.resolveRequest(resolution)),
          outputs: { [Symbol.asyncIterator]() {
          const iterator = outputs[Symbol.asyncIterator]();
          return forwarding(iterator, { next: () => track("pull", iterator.next()) });
        } } });
      },
      async close(input) {
        try {
          await session.close(input);
        } finally {
          closed.resolve(clock());
        }
      },
    });
  };
  return {
    closed: closed.promise,
    /** Each native operation in flight now, with when it settles on the observer's clock. */
    pending: () => [...pending].map(([settledAt, kind]) => ({ kind, settledAt })),
    driver: (driver: AgentProviderDriver): AgentProviderDriver => forwarding(driver, { async materialize(definition) {
      const instance = await driver.materialize(definition);
      const { adapter } = instance;
      return forwarding(instance, { adapter: forwarding(adapter, { async createSession(input) {
        const session = await adapter.createSession(input);
        return input.sessionId === sessionId ? observed(session) : session;
      } }) });
    } }),
  };
}

export type NativeCloseObserver = ReturnType<typeof observeNativeClose>;

/**
 * Opens the observed session, starts a turn and, after `turn.started`, enters a steer when the session offers one; reads on
 * until the provider holds a pull, which stays entered (with an interruption when the session offers one and no request is
 * open), and dispatches the scenario's resolution of a request the turn opened in the tick it closes the session
 * (`close_beside_turn`). A turn that holds no native work at the close fails the check. Each phase is judged on
 * the clock against its own deadline: the provider's own close within `timeoutMs` of its dispatch; every native pull or turn
 * operation in flight at that close within `cleanupTimeoutMs` of it, because the runtime joins them before it calls the raw
 * iterator's `return()`; and the iterator's own cleanup, joined separately, within `cleanupTimeoutMs` of the close too.
 * It reports which native operations were in flight at the close.
 */
export async function checkCloseBesideTurn(adapter: AgentValidatedProviderAdapter, observer: NativeCloseObserver, input: Readonly<{
  sessionId: AgentSessionId;
  workingDirectory: string;
  configuration: AgentSessionConfiguration;
  turn: AgentProviderStartTurnInput;
  timeoutMs: number;
  cleanupTimeoutMs: number;
  clock: () => number;
  /** The scenario's answer to an opened request, or `undefined` when it gives none. */
  resolutionFor: (request: AgentRequest) => Promise<AgentRequestResolution | undefined>;
}>): Promise<CloseBesideTurnObservation> {
  const { clock } = input;
  const session = await adapter.createSession({ sessionId: input.sessionId, workingDirectory: input.workingDirectory,
    configuration: input.configuration, onBindingCreated: () => {} });
  const execution = session.startTurn(input.turn);
  const iterator = execution.outputs[Symbol.asyncIterator]();
  let closing: Promise<number> | undefined;
  try {
    for (;;) {
      const next = await iterator.next();
      requireCheck(!next.done, "close_beside_turn", "The turn ended before turn.started.");
      if (next.value.kind === "event" && next.value.event.type === "turn.started") break;
    }
    /** Observed in the tick it is dispatched, so a provider that refuses at once raises no unhandled rejection. */
    const enter = (dispatch: () => unknown) => {
      try { Promise.resolve(dispatch()).catch(() => undefined); } catch { /* a refusal before dispatch leaves nothing in flight */ }
    };
    const { steering, interruption } = session;
    if (steering.kind === "supported") {
      enter(() => steering.steerTurn({ turnId: input.turn.turnId, parts: [{ type: "text", text: "Steer beside the close." }] }));
    }
    let request: AgentRequest | undefined;
    let held: Promise<unknown> | undefined;
    for (let pulls = 0; pulls < PULL_LIMIT && held === undefined; pulls += 1) {
      const pull = iterator.next();
      const next = await Promise.race([pull, macrotask()]);
      if (next === undefined) held = pull;
      else if (next.done || (next.value.kind === "event" && next.value.event.type === "turn.completed")) break;
      else if (next.value.kind === "event" && next.value.event.type === "request.opened") request = next.value.event.payload.request;
    }
    const resolution = request === undefined || held === undefined ? undefined : await input.resolutionFor(request).catch(() => undefined);
    if (held !== undefined) enter(() => held);
    if (held !== undefined && request === undefined && steering.kind !== "supported" && interruption.kind === "supported") {
      enter(() => interruption.interruptTurn({ turnId: input.turn.turnId, reason: "other" }));
    }
    await macrotask();
    if (request !== undefined && resolution !== undefined) {
      Promise.resolve(execution.resolveRequest({ resolution: parseAgentRequestResolutionFor(request, resolution) })).catch(() => undefined);
    }
    const inFlight = observer.pending();
    const pendingAtClose = Object.freeze(inFlight.map((operation) => operation.kind));
    requireCheck(pendingAtClose.length > 0, "close_beside_turn",
      "No native operation was in flight at the close: the scenario's turn must hold its output, or open a request, while it runs.");
    const dispatchedAt = clock();
    closing = Promise.resolve(session.close({ reason: "other" })).then(() => clock());
    closing.catch(() => undefined);
    const closedAt = await within(observer.closed, input.timeoutMs + WAIT_GRACE_MS, undefined);
    requireCheck(closedAt !== undefined && closedAt - dispatchedAt <= input.timeoutMs, "close_beside_turn",
      "The provider's close did not settle in time beside a held turn; it may wait for the turn iterator's return().");
    const operationsAt = await within(Promise.all(inFlight.map((operation) => operation.settledAt)), input.cleanupTimeoutMs + WAIT_GRACE_MS, undefined);
    requireCheck(operationsAt !== undefined && Math.max(closedAt, ...operationsAt) - closedAt <= input.cleanupTimeoutMs, "close_beside_turn",
      "A native pull or turn operation in flight at the close waited for the turn iterator's return().");
    const cleanedAt = await within(closing, input.cleanupTimeoutMs + WAIT_GRACE_MS, undefined);
    requireCheck(cleanedAt !== undefined && cleanedAt - closedAt <= input.cleanupTimeoutMs, "close_beside_turn",
      "The session close did not finish the turn iterator's cleanup in time.");
    return Object.freeze({ pendingAtClose });
  } finally {
    if (closing === undefined) await within(Promise.resolve(session.close({ reason: "other" })).catch(() => undefined), input.cleanupTimeoutMs + WAIT_GRACE_MS, undefined);
    await within(Promise.resolve(iterator.return?.()).catch(() => undefined), input.cleanupTimeoutMs + WAIT_GRACE_MS, undefined);
  }
}
