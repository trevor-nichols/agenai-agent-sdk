// ------------------------------------------------------------------------------------------------
//                clock.ts - Fake time for the cleanup contract enumerator: settle a call, and when - Dependencies: node:test mock timers
// ------------------------------------------------------------------------------------------------

import type { MockTimers } from "node:test";

export type Settled<Value> =
  | Readonly<{ kind: "pending" }>
  | Readonly<{ kind: "fulfilled"; value: Value; at: number }>
  | Readonly<{ kind: "rejected"; error: unknown; at: number }>;

/** Lets every reaction queued now, and those it queues, run (`setImmediate` is not mocked). */
export async function flush(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** `promise`'s settlement as it happens, with the fake time it happened at. */
export function watch<Value>(promise: Promise<Value>): () => Settled<Value> {
  let settled: Settled<Value> = { kind: "pending" };
  promise.then(
    (value) => { settled = { kind: "fulfilled", value, at: Date.now() }; },
    (error: unknown) => { settled = { kind: "rejected", error, at: Date.now() }; },
  );
  return () => settled;
}

/** Advances fake time in steps until `call` settles or `limitMs` has passed since it began. */
export async function settle<Value>(timers: MockTimers, call: () => Promise<Value>, limitMs: number, stepMs = 2_500): Promise<
  Readonly<{ settled: Settled<Value>; elapsed: number }>
> {
  const began = Date.now();
  const state = watch(new Promise<Value>((resolve) => { resolve(call()); }));
  await flush();
  while (state().kind === "pending" && Date.now() - began < limitMs) {
    timers.tick(stepMs);
    await flush();
  }
  const settled = state();
  return { settled, elapsed: settled.kind === "pending" ? Date.now() - began : settled.at - began };
}
