// ------------------------------------------------------------------------------------------------
//                keyWorkerGate.ts - The key worker's own program behind a gate at its message boundary - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';
import workerThreads, { type WorkerOptions } from 'node:worker_threads';

/** What one worker keeps from the provider: every message about the key whose PEM holds `key`, or all it sends after `afterAnswers` answers. */
export type KeyWorkerHold = Readonly<{ key?: string; afterAnswers?: number }>;

export interface GatedKeyWorker {
  /** How many blocks it has ended at least one attempt on, whether or not the provider received that answer. */
  readonly attempted: () => number;
  /** Whether it has tried to send an answer about the held key: an attempt on that key ended, and the answer was held. */
  readonly heldAnswer: () => boolean;
  /** How many answers the provider has received from it. */
  readonly delivered: () => number;
}

const ATTEMPTED = 0;
const HELD_ANSWER = 1;
const SENT = 2;

/**
 * The provider's program, unchanged, after a prelude at its outgoing port: each answer is counted in shared memory as
 * the worker sends it, before the gate decides whether the provider receives it.
 */
const gated = (program: string) => `
const { parentPort: port, workerData: gate } = require('node:worker_threads');
const counts = new Int32Array(gate.counts);
const attempted = new Set();
const send = port.postMessage.bind(port);
port.postMessage = (message) => {
  const answer = message.done !== true;
  if (answer && !attempted.has(message.block)) Atomics.store(counts, ${ATTEMPTED}, attempted.add(message.block).size);
  const aboutHeld = gate.key !== undefined && message.block.includes(gate.key);
  if (aboutHeld || (gate.afterAnswers !== undefined && Atomics.load(counts, ${SENT}) >= gate.afterAnswers)) {
    if (aboutHeld && answer) Atomics.store(counts, ${HELD_ANSWER}, 1);
    return;
  }
  if (answer) Atomics.add(counts, ${SENT}, 1);
  send(message);
};
{
${program}
}`;

/**
 * Runs every key worker the provider starts from now on behind the gate, the n-th holding `hold(n)`; the key worker is
 * the only `Worker` the provider makes. A run the test then ends never delivers what was held, as when the provider's
 * bound ends an attempt in flight. A run an earlier test left going would be counted too, so a test whose learning can
 * still start one disposes its set.
 */
export function gateKeyWorkers(t: TestContext, hold: (index: number) => KeyWorkerHold = () => ({})): readonly GatedKeyWorker[] {
  const Original = workerThreads.Worker;
  const workers: GatedKeyWorker[] = [];
  (workerThreads as { Worker: unknown }).Worker = class extends Original {
    constructor(program: string | URL, options?: WorkerOptions) {
      if (options?.eval !== true || typeof program !== 'string') throw new Error('The key worker runs an evaluated program.');
      const counts = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT);
      super(gated(program), { ...options, workerData: { counts, ...hold(workers.length) } });
      const view = new Int32Array(counts);
      let delivered = 0;
      this.on('message', (message: { readonly done?: true }) => { if (message.done !== true) delivered++; });
      workers.push({
        attempted: () => Atomics.load(view, ATTEMPTED),
        heldAnswer: () => Atomics.load(view, HELD_ANSWER) === 1,
        delivered: () => delivered,
      });
    }
  };
  syncBuiltinESMExports();
  t.after(() => { (workerThreads as { Worker: unknown }).Worker = Original; syncBuiltinESMExports(); });
  return workers;
}
