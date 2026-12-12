// ------------------------------------------------------------------------------------------------
//                unlockGate.ts - Passphrase attempts, and the publication's wait for them, behind a gate
// ------------------------------------------------------------------------------------------------
// The gate owns the two points where a test about later unlocking depends on the machine's speed: one planned
// attempt, which waits in the worker until the test releases it, and the publication's wait for attempts, which ends
// only when its attempts do or the test cuts it. A test then cuts a wait at an exact attempt and awaits a run's end
// instead of sleeping, so neither depends on what a key derivation costs.

import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';
import workerThreads, { type WorkerOptions } from 'node:worker_threads';

/** The attempt the gate holds: the first of `passphrase` on the encrypted key `key`, each when given, in any run. */
export type UnlockHold = Readonly<{ passphrase?: string; key?: string }>;

export interface GatedUnlockRun {
  /** Settles once its worker has exited and the provider has read everything it sent. */
  readonly ended: Promise<void>;
  /** Whether its worker has exited. */
  readonly exited: () => boolean;
}

export interface UnlockRunGate {
  readonly runs: readonly GatedUnlockRun[];
  /** The run with this index, counted from 0, once its worker has started. */
  readonly run: (index: number) => Promise<GatedUnlockRun>;
  /** Settles once a run's worker holds the attempt, after the provider received everything that worker sent before it. */
  readonly held: Promise<GatedUnlockRun>;
  /** Lets the held attempt run. */
  readonly release: () => void;
}

export interface UnlockWaitGate {
  /** Publication waits armed so far. */
  readonly armed: () => number;
  /** Publication waits armed and not yet ended, cut or cleared. */
  readonly outstanding: () => number;
  /** Ends every wait still waiting, as its bound would, once at least one is; resolves with how many it ended. */
  readonly cut: () => Promise<number>;
}

const HELD = 'unlockGateHeld';
const CLAIMED = 0;
const RELEASED = 1;
/** Taken before any test mocks the timers, so the gate's own timers run in real time. */
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
/** How long anything the gate hands out may stay unsettled before it fails, naming what never came. */
const WATCHDOG_MS = 60_000;
/**
 * The provider's unlock module: it makes the passphrase worker and arms the publication's wait, its one timer. Its source,
 * or its build, which an instance opened through the package's entry would run.
 */
const UNLOCKER = /\/(?:src|dist)\/node\/unlockAttempts\.[jt]s:\d/u;
/** The test contexts each gate is installed in: one per context, since a second would stack over the first. */
const runGates = new WeakSet<object>();
const waitGates = new WeakSet<object>();

/** The frame that called the timer function or the worker's constructor: the first one outside Node's internals and this file. */
const caller = () => (new Error().stack ?? '').split('\n').slice(1)
  .find((frame) => !frame.includes('node:internal') && !frame.includes('/tests/support/unlockGate.ts')) ?? '';

/**
 * `promise`, with a referenced timer of the gate's own until it settles: the passphrase worker is unreferenced by design, so
 * without one Node 22 can find the event loop empty while a run works, and cancel the test.
 */
function awaited<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<never>((_, reject) => {
    timer = realSetTimeout(() => reject(new Error(`Expected ${what} within ${WATCHDOG_MS} ms.`)), WATCHDOG_MS);
  });
  return Promise.race([promise, watchdog]).finally(() => realClearTimeout(timer));
}

/** The provider's program, unchanged, after a prelude that holds the planned attempt before it derives. */
const gated = (program: string) => `
const { parentPort, workerData: gate } = require('node:worker_threads');
const crypto = require('node:crypto');
const open = crypto.createPrivateKey;
const shared = new Int32Array(gate.shared);
crypto.createPrivateKey = function gatedAttempt(options) {
  const hold = gate.hold;
  if (hold && (hold.passphrase === undefined || options.passphrase === hold.passphrase)
    && (hold.key === undefined || String(options.key).trim() === hold.key) && Atomics.compareExchange(shared, ${CLAIMED}, 0, 1) === 0) {
    parentPort.postMessage({ ${HELD}: true });
    Atomics.wait(shared, ${RELEASED}, 0);
  }
  return open.apply(this, arguments);
};
{
${program}
}`;

/**
 * Runs every passphrase worker the provider's unlock module starts from now on behind the gate; every other worker runs as
 * usual. The first attempt that matches `hold` waits until `release`, in whichever run makes it, and no later attempt is
 * held. Every hold is released when the test ends. A test context takes one run gate.
 */
export function gateUnlockRuns(t: Pick<TestContext, 'after'>, hold?: UnlockHold): UnlockRunGate {
  if (runGates.has(t)) throw new Error('A test context takes one unlock run gate.');
  runGates.add(t);
  const Original = workerThreads.Worker;
  const shared = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
  const runs: GatedUnlockRun[] = [];
  const waiters: { index: number; resolve: (run: GatedUnlockRun) => void }[] = [];
  const held = Promise.withResolvers<GatedUnlockRun>();
  const planned = hold && { ...hold, ...(hold.key === undefined ? {} : { key: hold.key.trim() }) };
  const Gated = class extends Original {
    constructor(program: string | URL, options?: WorkerOptions) {
      if (options?.eval !== true || typeof program !== 'string' || !program.includes('createPrivateKey') || !UNLOCKER.test(caller())) {
        super(program, options);
        return;
      }
      super(gated(program), { ...options, workerData: { shared, hold: planned } });
      const ended = Promise.withResolvers<void>();
      let exited = false;
      this.once('exit', () => { exited = true; ended.resolve(); });
      const run: GatedUnlockRun = Object.freeze({ get ended() { return awaited(ended.promise, 'the run to end'); }, exited: () => exited });
      runs.push(run);
      for (const waiter of waiters.splice(0)) {
        if (waiter.index < runs.length) waiter.resolve(runs[waiter.index]!);
        else waiters.push(waiter);
      }
      this.emit = (event: string | symbol, ...args: unknown[]) => {
        if (event === 'message' && (args[0] as Record<string, unknown> | null)?.[HELD] === true) {
          held.resolve(run);
          return true;
        }
        return Original.prototype.emit.call(this, event, ...args);
      };
    }
  };
  (workerThreads as { Worker: unknown }).Worker = Gated;
  syncBuiltinESMExports();
  const release = () => {
    Atomics.store(new Int32Array(shared), RELEASED, 1);
    Atomics.notify(new Int32Array(shared), RELEASED);
  };
  // Hooks run in the order they were added, so a wrapper installed before this one restores its own original first.
  t.after(() => {
    release();
    if (workerThreads.Worker !== Gated) return;
    (workerThreads as { Worker: unknown }).Worker = Original;
    syncBuiltinESMExports();
  });
  const run = (index: number) => awaited(new Promise<GatedUnlockRun>((resolve) => {
    if (index < runs.length) resolve(runs[index]!);
    else waiters.push({ index, resolve });
  }), `run ${index} to start`);
  return Object.freeze({ runs, run, get held() { return awaited(held.promise, 'the planned attempt to be held'); }, release });
}

/**
 * From now on, a publication's wait for passphrase attempts ends when they do, or when the test cuts it: its bound does not
 * fire on its own. Until it ends, a wait holds a referenced timer, as its bound did; past the watchdog it ends as the bound
 * would. Every other timer runs as usual. A test context takes one wait gate.
 */
export function gateUnlockWaits(t: Pick<TestContext, 'mock'>): UnlockWaitGate {
  if (waitGates.has(t)) throw new Error('A test context takes one unlock wait gate.');
  waitGates.add(t);
  const { setTimeout: setTimer, clearTimeout: clearTimer } = globalThis;
  const waiting = new Map<object, { readonly keep: ReturnType<typeof setTimeout>; readonly expire: () => void }>();
  let armed = 0;
  let onArmed: (() => void) | undefined;
  const finish = (handle: object, expired: boolean) => {
    const wait = waiting.get(handle);
    if (!wait) return;
    waiting.delete(handle);
    realClearTimeout(wait.keep);
    if (expired) wait.expire();
  };
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (!UNLOCKER.test(caller())) return setTimer(callback, ms, ...args);
    const handle = Object.freeze({});
    waiting.set(handle, { keep: realSetTimeout(() => finish(handle, true), WATCHDOG_MS), expire: () => callback(...args) });
    armed += 1;
    onArmed?.();
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle: Parameters<typeof clearTimeout>[0]) => {
    if (waiting.has(handle as object)) finish(handle as object, false);
    else clearTimer(handle);
  });
  return Object.freeze({
    armed: () => armed,
    outstanding: () => waiting.size,
    async cut() {
      if (waiting.size === 0) await awaited(new Promise<void>((resolve) => { onArmed = resolve; }), 'a publication to wait for attempts');
      onArmed = undefined;
      const ending = [...waiting.keys()];
      for (const handle of ending) finish(handle, true);
      return ending.length;
    },
  });
}
