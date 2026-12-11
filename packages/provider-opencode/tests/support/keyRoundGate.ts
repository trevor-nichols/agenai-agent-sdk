// ------------------------------------------------------------------------------------------------
//                keyRoundGate.ts - Each round of encrypted-key attempts behind a gate: its bound, and its helper's answers - Node test support
// ------------------------------------------------------------------------------------------------

import childProcess, { type ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import type { TestContext } from 'node:test';

import { OPENCODE_KEY_HELPER } from '../../src/node/keyOpening.js';

/**
 * How one round runs. With `cutAfter`, its bound fires once its helper has started (0) or answered that many attempts,
 * and the provider receives exactly those answers. Without it, the round has no bound: it ends when its helper does.
 * Output a round holds still waits only the guard's own `keyOpeningMs`.
 */
export type KeyRoundPlan = Readonly<{ cutAfter?: number }>;

export interface GatedKeyRound {
  /** Attempts its helper answered, whether or not the provider received them. */
  readonly answered: () => number;
  /** Attempts the provider received. */
  readonly delivered: () => number;
  readonly cut: () => boolean;
  /** Settles once its helper exited and the provider read everything it was given. */
  readonly ended: Promise<void>;
}

export interface KeyRoundGate {
  readonly rounds: readonly GatedKeyRound[];
  /** The round with this index, counted from 0, once it has started. */
  readonly round: (index: number) => Promise<GatedKeyRound>;
  /** The first round to start after this call. */
  readonly next: () => Promise<GatedKeyRound>;
}

/** The round's bound is the one `AbortSignal.timeout` the credential set asks for. */
const BOUND_CALLER = /\/src\/node\/credentialSet\.ts/u;

/**
 * Every round of key attempts the provider starts from now on runs as `plan(index)` says, whatever the machine's speed:
 * its bound fires only as planned, and answers its helper sends past the cut never reach the provider, as when a bound
 * ends an attempt in flight. One round runs at a time with one helper, so each helper started belongs to the latest round.
 */
export function gateKeyRounds(t: TestContext, plan: (index: number) => KeyRoundPlan = () => ({})): KeyRoundGate {
  const rounds: GatedKeyRound[] = [];
  const waiters: { index: number; resolve: (round: GatedKeyRound) => void }[] = [];
  let awaiting: ((child: ChildProcess) => void) | undefined;

  const start = (planned: KeyRoundPlan): AbortSignal => {
    const bound = new AbortController();
    const ended = Promise.withResolvers<void>();
    let [answered, delivered] = [0, 0];
    const fire = () => { if (!bound.signal.aborted) bound.abort(new DOMException('The round\'s bound fired.', 'TimeoutError')); };
    const round: GatedKeyRound = Object.freeze({ answered: () => answered, delivered: () => delivered, cut: () => bound.signal.aborted,
      ended: ended.promise });
    awaiting = (child) => {
      awaiting = undefined;
      const real = child.stdout!;
      const gated = new PassThrough();
      Object.defineProperty(child, 'stdout', { value: gated, configurable: true, enumerable: true, writable: true });
      real.setEncoding('utf8');
      (real as { unref?: () => void }).unref?.();
      let buffered = '';
      real.on('data', (chunk: string) => {
        buffered += chunk;
        for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
          const line = buffered.slice(0, end + 1);
          buffered = buffered.slice(end + 1);
          const answer = (JSON.parse(line) as { done?: true }).done !== true;
          if (answer) answered++;
          if (bound.signal.aborted) continue;
          gated.write(line);
          if (answer) delivered++;
          if (planned.cutAfter !== undefined && delivered >= planned.cutAfter) fire();
        }
      });
      real.once('close', () => gated.end());
      void Promise.all([new Promise((resolve) => gated.once('close', resolve)), new Promise((resolve) => child.once('exit', resolve))])
        .then(() => ended.resolve());
      // The provider listens for the bound right after the spawn returns, in the same synchronous step; a microtask fires it
      // before any of the helper's output is read.
      if (planned.cutAfter === 0) queueMicrotask(fire);
    };
    rounds.push(round);
    for (const waiter of waiters.splice(0)) {
      if (waiter.index < rounds.length) waiter.resolve(rounds[waiter.index]!);
      else waiters.push(waiter);
    }
    return bound.signal;
  };

  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => (BOUND_CALLER.test(new Error().stack ?? '') ? start(plan(rounds.length)) : timeout.call(AbortSignal, ms)));
  const spawn = childProcess.spawn as (...args: unknown[]) => ChildProcess;
  (childProcess as { spawn: unknown }).spawn = function gatedSpawn(this: unknown, ...args: unknown[]) {
    const child = spawn.apply(this, args);
    const command = args[1];
    if (Array.isArray(command) && String(command[1]).includes(OPENCODE_KEY_HELPER)) {
      if (!awaiting) throw new Error('A key helper started outside a round.');
      awaiting(child);
    }
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    (childProcess as { spawn: unknown }).spawn = spawn;
    syncBuiltinESMExports();
  });

  const round = (index: number) => new Promise<GatedKeyRound>((resolve) => {
    if (index < rounds.length) resolve(rounds[index]!);
    else waiters.push({ index, resolve });
  });
  return Object.freeze({ rounds, round, next: () => round(rounds.length) });
}
