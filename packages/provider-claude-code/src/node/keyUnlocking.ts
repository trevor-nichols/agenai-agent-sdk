// ------------------------------------------------------------------------------------------------
//                keyUnlocking.ts - Encrypted private keys opened with the passphrases the provider protects (checklist 6)
// ------------------------------------------------------------------------------------------------
// An encrypted PEM key whose passphrase the provider also protects (CLAUDE_CODE_CLIENT_KEY with its
// passphrase, an Azure certificate with its password, a declared key beside a declared passphrase) is
// also protected decrypted, in every form a tool prints it: PKCS#8 and PKCS#1 or SEC1, each as JSON
// escapes it. Each attempt derives a key (scrypt costs tens of milliseconds), so attempts never run on
// the event loop or inside a read's deadline: the reads queue them, and a background run starts once no
// read is learning, in a worker thread, under its own bound. A bound that runs out ends the run with a
// warning and keeps every attempt it did not finish for the next run (the next read or turn), never
// dropping one; a turn during which attempts are pending, or start, warns. Nothing native ever waits for a run. At most one
// worker exists: a run ends only once its worker has exited (a terminated worker still deriving a key in native code exits when the
// derivation returns), and a new run never starts before that. The worker and the bound never keep the process alive, and dispose
// stops the worker and learns nothing more.

import { Worker } from 'node:worker_threads';
import { type ClaudeCodeLearnedValue, claudeCodeOpenedKey } from './credentialVariables.js';

/** How long one background run may take before its unfinished attempts wait for the next. */
export const CLAUDE_CODE_KEY_UNLOCK_MS = 5_000;
/** A passphrase longer than this, or holding a line break, is not tried. */
const PASSPHRASE_MAX = 1_024;

/** The worker: one attempt per message, answered with the decrypted key's forms (none when the passphrase does not open it). */
const WORKER = `
const { parentPort } = require('node:worker_threads');
const { createPrivateKey } = require('node:crypto');
parentPort.on('message', ({ block, passphrase }) => {
  let forms = [];
  try {
    const key = createPrivateKey({ key: block, format: 'pem', passphrase });
    const legacy = key.asymmetricKeyType === 'rsa' ? 'pkcs1' : key.asymmetricKeyType === 'ec' ? 'sec1' : undefined;
    forms = [key.export({ type: 'pkcs8', format: 'pem' }).toString(), ...(legacy ? [key.export({ type: legacy, format: 'pem' }).toString()] : [])];
  } catch {}
  parentPort.postMessage(forms);
});
`;

export interface ClaudeCodeKeyUnlocker {
  /** Queues `block` (an encrypted private key) for each of `passphrases` not yet tried; nothing runs until `run`. */
  readonly offer: (block: string, passphrases: readonly string[]) => void;
  /** Starts a background run of every queued attempt, unless one is running; nothing waits for it. */
  readonly run: () => void;
  /** Whether attempts are queued or running. */
  readonly pending: () => boolean;
  /** How many background runs have started (a turn during which one starts warns). */
  readonly started: () => number;
  /** Resolves once the current run, if any, has ended. */
  readonly settled: () => Promise<void>;
  readonly dispose: () => void;
}

export function createClaudeCodeKeyUnlocker(input: {
  /** The decrypted forms of a key a passphrase opened. */
  readonly learn: (values: readonly ClaudeCodeLearnedValue[]) => void;
  /** A run's bound ran out with attempts left: they wait for the next run. */
  readonly expired?: () => void;
  readonly boundMs?: number;
}): ClaudeCodeKeyUnlocker {
  /** Each block still locked, with the passphrases left to try on it, in order. */
  const queue = new Map<string, string[]>();
  const tried = new Map<string, Set<string>>();
  const opened = new Set<string>();
  let running: Promise<void> | undefined;
  let runs = 0;
  let disposed = false;
  let worker: Worker | undefined;

  const next = (): readonly [string, string] | undefined => {
    for (const [block, passphrases] of queue) {
      if (passphrases.length > 0) return [block, passphrases[0]!];
      queue.delete(block);
    }
    return undefined;
  };

  async function background(): Promise<void> {
    const ends = Date.now() + (input.boundMs ?? CLAUDE_CODE_KEY_UNLOCK_MS);
    const thread = new Worker(WORKER, { eval: true });
    worker = thread;
    // One listener for the run's life, every listener attached before unref: attaching a `message` listener refs the worker again,
    // and a worker so ref'd keeps the process alive through every attempt.
    const answers: ((forms: readonly string[]) => void)[] = [];
    thread.on('message', (forms: readonly string[]) => answers.shift()?.(forms));
    const failed = new Promise<undefined>((resolve) => { thread.once('error', () => resolve(undefined)); thread.once('exit', () => resolve(undefined)); });
    thread.unref();
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => { expired = true; resolve(undefined); }, Math.max(0, ends - Date.now()));
      timer.unref?.();
    });
    try {
      for (let attempt = next(); attempt && !disposed; attempt = next()) {
        const [block, passphrase] = attempt;
        const answer = new Promise<readonly string[]>((resolve) => { answers.push(resolve); });
        thread.postMessage({ block, passphrase });
        const forms = await Promise.race([answer, bound, failed]);
        // Cut off by the bound or a failed worker: this attempt, and every one after it, stays queued for the next run.
        if (forms === undefined || disposed) break;
        queue.get(block)?.shift();
        if (forms.length > 0) {
          queue.delete(block);
          opened.add(block);
          input.learn(claudeCodeOpenedKey(forms.flatMap((form) => [form, form.trim()])));
        } else {
          (tried.get(block) ?? tried.set(block, new Set()).get(block)!).add(passphrase);
        }
      }
    } finally {
      clearTimeout(timer);
      worker = undefined;
      await thread.terminate();
    }
    if (next() && !disposed && expired) input.expired?.();
  }

  return Object.freeze({
    offer(block: string, passphrases: readonly string[]) {
      if (opened.has(block) || disposed) return;
      const left = queue.get(block) ?? [];
      const done = tried.get(block);
      for (const passphrase of passphrases) {
        if (passphrase.length === 0 || passphrase.length > PASSPHRASE_MAX || passphrase.includes('\n')) continue;
        if (!done?.has(passphrase) && !left.includes(passphrase)) left.push(passphrase);
      }
      if (left.length > 0) queue.set(block, left);
    },
    run() {
      if (running || disposed || !next()) return;
      runs += 1;
      running = background().catch(() => undefined).finally(() => { running = undefined; });
    },
    pending: () => running !== undefined || next() !== undefined,
    started: () => runs,
    settled: () => running ?? Promise.resolve(),
    dispose() {
      disposed = true;
      queue.clear();
      void worker?.terminate();
    },
  });
}
