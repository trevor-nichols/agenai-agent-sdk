// ------------------------------------------------------------------------------------------------
//                keyRunGate.ts - Each background run of passphrase attempts behind a gate: its bound, and its worker's answers
// ------------------------------------------------------------------------------------------------
// A run's bound is the one timer `src/node/keyUnlocking.ts` arms. The gate fires it only as the test plans: as the run's
// worker answers the attempt after a planned number, which the unlocker then never receives, as when the bound ends an
// attempt in flight. A test so cuts each run at an exact attempt, whatever an scrypt derivation costs.

import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';
import workerThreads, { type WorkerOptions } from 'node:worker_threads';

/** How one run goes. With `cutAfter`, its bound fires once its worker answers more attempts; without it, it has no bound. */
export type KeyRunPlan = Readonly<{ cutAfter?: number }>;

export interface GatedKeyRun {
  /** Answers the unlocker received. */
  readonly delivered: () => number;
  /** Whether the gate fired its bound. */
  readonly cut: () => boolean;
  /** Settles once its worker has exited. */
  readonly ended: Promise<void>;
}

/**
 * The unlocker's module, which makes each run's worker and arms its bound, its one timer: its source, or its build, which
 * an instance opened through the package's entry runs.
 */
const UNLOCKER = /\/(?:src|dist)\/node\/keyUnlocking\.[jt]s:\d/u;
/** The gate installed in each test context: one per context, since a second would stack over the first. */
const installed = new WeakMap<object, Readonly<{ runs: readonly GatedKeyRun[]; planned: boolean }>>();
/** Taken before any test mocks the timers, so the gate's own timer runs in real time. */
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
/** How long a run's end may stay unsettled before it fails. */
const WATCHDOG_MS = 60_000;

/**
 * `promise`, with a referenced timer of the gate's own until it settles: the unlocker's worker and bound are unreferenced by
 * design, so without one Node 22 can find the event loop empty while a run works, and cancel the test.
 */
function awaited<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<never>((_, reject) => {
    timer = realSetTimeout(() => reject(new Error(`Expected ${what} within ${WATCHDOG_MS} ms.`)), WATCHDOG_MS);
  });
  return Promise.race([promise, watchdog]).finally(() => realClearTimeout(timer));
}

/** The frame that called the timer function or the worker's constructor: the first one outside Node's internals and this file. */
const caller = () => (new Error().stack ?? '').split('\n').slice(1)
  .find((frame) => !frame.includes('node:internal') && !frame.includes('/tests/support/keyRunGate.ts')) ?? '';

/**
 * Every run the unlocker starts from now on, in this test context, goes as `plan(index)` says: its worker, the evaluated
 * program that opens keys, is the only one the unlocker makes, one per run, and its bound fires only as planned; without a
 * plan, no run has a bound. Every other worker and timer runs as usual. A context takes one gate.
 */
export function gateKeyRuns(t: Pick<TestContext, 'after' | 'mock'>, plan?: (index: number) => KeyRunPlan): readonly GatedKeyRun[] {
  if (installed.has(t)) throw new Error('A test context takes one key-run gate; keyRunsOf reuses the one it has.');
  const Original = workerThreads.Worker;
  const { setTimeout: setTimer, clearTimeout: clearTimer } = globalThis;
  const runs: GatedKeyRun[] = [];
  installed.set(t, Object.freeze({ runs, planned: plan !== undefined }));
  const bounds = new Map<object, () => void>();
  let latest: { fire?: () => void; fired: boolean } | undefined;
  const Gated = class extends Original {
    constructor(program: string | URL, options?: WorkerOptions) {
      const unlocker = options?.eval === true && typeof program === 'string' && program.includes('createPrivateKey') && UNLOCKER.test(caller());
      super(program, options);
      if (!unlocker) return;
      const { cutAfter } = plan?.(runs.length) ?? {};
      const run: { fire?: () => void; fired: boolean } = { fired: false };
      latest = run;
      let [answered, delivered] = [0, 0];
      const ended = Promise.withResolvers<void>();
      this.once('exit', () => ended.resolve());
      runs.push(Object.freeze({ delivered: () => delivered, cut: () => run.fired, get ended() { return awaited(ended.promise, 'the run to end'); } }));
      this.emit = (event: string | symbol, ...args: unknown[]) => {
        if (event === 'message') {
          answered += 1;
          if (cutAfter !== undefined && answered > cutAfter) {
            if (!run.fired) {
              run.fired = true;
              run.fire?.();
            }
            return true;
          }
          delivered += 1;
        }
        return Original.prototype.emit.call(this, event, ...args);
      };
    }
  };
  (workerThreads as { Worker: unknown }).Worker = Gated;
  syncBuiltinESMExports();
  // Hooks run in the order they were added, so a wrapper installed before this one restores its own original first.
  t.after(() => {
    if (workerThreads.Worker !== Gated) return;
    (workerThreads as { Worker: unknown }).Worker = Original;
    syncBuiltinESMExports();
  });
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (!UNLOCKER.test(caller())) return setTimer(callback, ms, ...args);
    const run = latest;
    if (!run || run.fire) throw new Error('A run armed its bound before its worker started, or armed a second one.');
    const handle: { readonly unref: () => unknown } = Object.freeze({ unref: () => handle });
    run.fire = () => { if (bounds.delete(handle)) callback(...args); };
    bounds.set(handle, run.fire);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle: Parameters<typeof clearTimeout>[0]) => {
    if (!bounds.delete(handle as object)) clearTimer(handle);
  });
  return runs;
}

/** The context's gate without a plan, installed on its first use: calls in one test share it. */
export function keyRunsOf(t: Pick<TestContext, 'after' | 'mock'>): readonly GatedKeyRun[] {
  const gate = installed.get(t);
  if (gate?.planned) throw new Error('This test context\'s key-run gate cuts runs by plan.');
  return gate?.runs ?? gateKeyRuns(t);
}
