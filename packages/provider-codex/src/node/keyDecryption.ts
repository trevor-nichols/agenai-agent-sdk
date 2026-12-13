// ------------------------------------------------------------------------------------------------
//                keyDecryption.ts - Encrypted private keys tried with protected values as passphrases, in a worker under its own bound - Dependencies: storeFields
// ------------------------------------------------------------------------------------------------

import { Worker } from 'node:worker_threads';

import { codexEncryptedPemBlocks } from './storeFields.js';

/** No passphrase a tool accepts is longer; a longer value is not tried as one. */
const MAX_PASSPHRASE = 1_024;
/** How long one run of attempts may take; an scrypt-encrypted key costs tens of milliseconds an attempt. */
export const CODEX_KEY_DECRYPTION_TIMEOUT_MS = 10_000;
export const CODEX_DECRYPTED_KEY_FORMS_UNTRACED = 'codex_decrypted_key_forms_untraced';
/** A turn's warning that attempts were still pending as it started, so a decrypted key it prints may not be replaced. */
export const CODEX_DECRYPTED_KEY_FORMS_PENDING = 'codex_decrypted_key_forms_pending';

/**
 * The worker's whole program: each block tried with its passphrases until one opens it, so the key derivation never
 * runs on the event loop. Each attempt is answered as it ends, with the unencrypted PKCS#8 or `null`, then the block.
 */
const WORKER = `
const { parentPort } = require('node:worker_threads');
const { createPrivateKey } = require('node:crypto');
parentPort.on('message', ({ block, passphrases }) => {
  for (const passphrase of passphrases) {
    let pem = null;
    try {
      pem = String(createPrivateKey({ key: block, passphrase }).export({ format: 'pem', type: 'pkcs8' }));
    } catch {}
    parentPort.postMessage({ block, passphrase, pem });
    if (pem !== null) break;
  }
  parentPort.postMessage({ block, done: true });
});`;
type Answer = Readonly<{ block: string; passphrase: string; pem: string | null }> | Readonly<{ block: string; done: true }>;

export interface CodexKeyDecryption {
  /** Notes each encrypted private-key block `value` holds. */
  readonly note: (value: string) => void;
  /**
   * Tries every protected value not yet tried on each noted block, starting only after the caller's learning returns.
   * Nothing waits on it: learning, replacement and native work go on with the values known so far. A value a run's
   * bound cut off before its attempt ended is tried again by the next run.
   */
  readonly schedule: () => void;
  /** Whether a value still waits for its attempt to end on a block no value opened, in a run going or a later one. */
  readonly pending: () => boolean;
  /** How many runs have started, so a turn can tell that one began while it ran. */
  readonly runs: () => number;
  /** Ends the run going and every later one, with no diagnostic; settles once its worker exited. */
  readonly dispose: () => Promise<void>;
}

export function createCodexKeyDecryption(input: Readonly<{
  values: () => readonly string[];
  /** A block opened, as unencrypted PKCS#8. */
  decrypted: (pkcs8: string) => void;
  /** A run ran out its bound, or its worker failed, with attempts left: those keys' decrypted forms are unknown for now. */
  untraced: () => void;
  timeoutMs?: number;
}>): CodexKeyDecryption {
  /** Each encrypted block: the values whose attempt on it ended, and whether one opened it. */
  const blocks = new Map<string, { readonly tried: Set<string>; opened: boolean }>();
  let running = false;
  let disposed = false;
  let started = 0;
  /** Ends the run going as its bound would. */
  let stop: (() => void) | null = null;
  /** The run going, through its worker's exit. */
  let current: Promise<void> = Promise.resolve();
  /** Learning came during the current run, before its bound cut it off. */
  let again = false;
  /** The bound cut the current run off, and learning came after. */
  let cut = false;
  let after = false;
  const untried = (entry: { readonly tried: Set<string>; opened: boolean }) => entry.opened ? []
    : input.values().filter((value) => !entry.tried.has(value) && value.length <= MAX_PASSPHRASE && !value.includes('-----BEGIN'));
  const due = () => [...blocks].flatMap(([block, entry]) => {
    const passphrases = untried(entry);
    return passphrases.length > 0 ? [{ block, passphrases }] : [];
  });
  /** One run over every value due; whether it ended before its bound. */
  const pass = async (): Promise<boolean> => {
    const work = due();
    // Once disposed, no worker starts again, whatever learning or rerun asks for one.
    if (disposed || work.length === 0) return true;
    started += 1;
    // The host's environment and preloads stay out of the worker: it runs this program alone.
    const worker = new Worker(WORKER, { eval: true, env: {}, execArgv: [] });
    try {
      return await new Promise<boolean>((resolve) => {
        let open = work.length;
        let ended = false;
        const end = (complete: boolean) => {
          if (ended) return;
          ended = true;
          stop = null;
          clearTimeout(timer);
          cut = !complete;
          if (!complete && !disposed) input.untraced();
          resolve(complete);
        };
        stop = () => end(false);
        const timer = setTimeout(() => end(false), input.timeoutMs ?? CODEX_KEY_DECRYPTION_TIMEOUT_MS);
        timer.unref();
        // Only an attempt the worker finished counts as tried; one the bound cut off waits for the next run.
        worker.on('message', (answer: Answer) => {
          if ('done' in answer) {
            if (--open === 0) end(true);
            return;
          }
          const entry = blocks.get(answer.block)!;
          // A value counts as tried on a key only once the key it opened is protected; an answer the bound's end
          // drops leaves both undone, for a later run.
          if (answer.pem !== null) {
            input.decrypted(answer.pem);
            entry.opened = true;
          }
          entry.tried.add(answer.passphrase);
        });
        worker.once('error', () => end(false));
        worker.once('exit', () => end(open === 0));
        // A `message` listener refs the worker again, so only now does unref keep it from holding the process.
        worker.unref();
        for (const item of work) worker.postMessage(item);
      });
    } finally {
      await worker.terminate();
    }
  };
  const run = () => {
    if (running) {
      // Learning during a run is tried right after it. After the bound cut a run off, what is left waits for learning
      // that comes later, so each expiry warns once.
      if (cut) after = true;
      else again = true;
      return;
    }
    running = true;
    cut = false;
    current = new Promise<void>((resolve) => setImmediate(resolve)).then(pass).catch(() => {
      if (!disposed) input.untraced();
      return false;
    }).then((complete) => {
      running = false;
      const rerun = (again && complete) || after;
      again = false;
      after = false;
      if (rerun) run();
    });
  };
  return Object.freeze({
    note(value: string) {
      if (!value.includes('PRIVATE KEY-----')) return;
      // A block's JSON-escaped form, `\n` written out, is the same key and no PEM: only the block itself is tried.
      for (const block of codexEncryptedPemBlocks(value)) {
        if (!block.includes('\\') && !blocks.has(block)) blocks.set(block, { tried: new Set(), opened: false });
      }
    },
    schedule() {
      if (blocks.size > 0) run();
    },
    pending: () => [...blocks.values()].some((entry) => untried(entry).length > 0),
    runs: () => started,
    async dispose() {
      disposed = true;
      stop?.();
      await current;
    },
  });
}
