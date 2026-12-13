// ------------------------------------------------------------------------------------------------
//                keyOpening.ts - Encrypted private keys tried with candidate passphrases off the event loop (item 6, reviews 25 B and 26 B) - Dependencies: node:child_process
// ------------------------------------------------------------------------------------------------

import { spawn } from 'node:child_process';

/** How long one round of attempts may take: an scrypt-encrypted key costs tens of milliseconds a passphrase. */
export const OPENCODE_KEY_OPENING_MS = 10_000;
/** How soon a round cut short by its bound is followed by another, in the background. */
export const OPENCODE_KEY_RETRY_MS = 250;
/** The longest wait between background rounds that each tried nothing new (a derivation that never fits the bound). */
export const OPENCODE_KEY_RETRY_MAX_MS = 30_000;

/** What the helper process's command line begins with, so a process listing names it. */
export const OPENCODE_KEY_HELPER = 'agen-ai opencode key helper';

/** The derivation: each block tried with its passphrases in order, every attempt posted as it is made. */
const DERIVE = `const { parentPort, workerData } = require('node:worker_threads');
const { createPrivateKey } = require('node:crypto');
workerData.forEach(({ block, passphrases }, job) => {
  for (const [index, passphrase] of passphrases.entries()) {
    let opened;
    try { opened = String(createPrivateKey({ key: block, format: 'pem', passphrase }).export({ type: 'pkcs8', format: 'pem' })); } catch {}
    parentPort.postMessage({ job, tried: index, opened });
    if (opened !== undefined) break;
  }
});`;

/**
 * The helper process, as source (a module path would differ between the package's build and its sources). A native key
 * derivation cannot be interrupted inside a thread, so it runs in a process the provider can stop at once; the
 * derivation runs in a worker thread of that process, which keeps the helper's own thread free to see its stdin close,
 * so the helper ends as soon as the provider's process does, never orphaned. It ends itself with `SIGKILL`, since an
 * exit would first wait for the deriving thread.
 */
const HELPER = `// ${OPENCODE_KEY_HELPER}
const { Worker } = require('node:worker_threads');
let input = '';
let started = false;
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => process.kill(process.pid, 'SIGKILL'));
process.stdin.on('data', (chunk) => {
  if (started) return;
  input += chunk;
  const end = input.indexOf('\\n');
  if (end < 0) return;
  started = true;
  const worker = new Worker(${JSON.stringify(DERIVE)}, { eval: true, workerData: JSON.parse(input.slice(0, end)) });
  worker.on('message', (message) => process.stdout.write(JSON.stringify(message) + '\\n'));
  worker.on('error', () => process.exit(1));
  worker.on('exit', () => process.stdout.write(JSON.stringify({ done: true }) + '\\n', () => process.exit(0)));
});`;

export type OpenCodeKeyOpeningJob = Readonly<{ block: string; passphrases: readonly string[] }>;
type HelperMessage = Readonly<{ done?: true; job?: number; tried?: number; opened?: string }>;

/**
 * The helper's environment: no preload of the host's and no inherited descriptor, only this process's own home, which
 * keeps it from resolving another, and, under Electron (an editor's extension host), the switch that runs its
 * executable as Node rather than the application.
 */
export function openCodeKeyHelperEnvironment(env: NodeJS.ProcessEnv = process.env, versions: NodeJS.ProcessVersions = process.versions):
  Readonly<Record<string, string>> {
  return Object.freeze({ ...(env.HOME ? { HOME: env.HOME } : {}), ...(versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) });
}

/**
 * Each block opened in a helper process, so a slow key derivation never holds the event loop: resolves with the PKCS#8
 * of every block a passphrase opened. `attempted` is told each attempt the helper made as it is made, with the key it
 * opened, so a round `signal` cuts short (it rejects, the helper stopped) loses neither a key it opened nor an attempt
 * it made. It settles only once the helper has exited, so the next round never runs beside it. The helper holds
 * nothing of this process open.
 */
export function openCodeOpenKeys(jobs: readonly OpenCodeKeyOpeningJob[], signal: AbortSignal,
  attempted: (block: string, passphrase: string, opened: string | undefined) => void = () => undefined): Promise<ReadonlyMap<string, string>> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const opened = new Map<string, string>();
    const helper = spawn(process.execPath, ['-e', HELPER], { env: openCodeKeyHelperEnvironment(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let outcome: (() => void) | undefined;
    const stop = (settle: () => void) => {
      outcome ??= settle;
      signal.removeEventListener('abort', aborted);
      if (helper.exitCode === null && helper.signalCode === null) helper.kill('SIGKILL');
    };
    const aborted = () => stop(() => reject(signal.reason));
    signal.addEventListener('abort', aborted, { once: true });
    let buffered = '';
    helper.stdout.setEncoding('utf8');
    helper.stdout.on('data', (chunk: string) => {
      buffered += chunk;
      for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
        const message = JSON.parse(buffered.slice(0, end)) as HelperMessage;
        buffered = buffered.slice(end + 1);
        if (message.done) stop(() => resolve(opened));
        const job = message.job === undefined ? undefined : jobs[message.job];
        const passphrase = job && message.tried !== undefined ? job.passphrases[message.tried] : undefined;
        if (job && message.opened !== undefined) opened.set(job.block, message.opened);
        if (job && passphrase !== undefined) attempted(job.block, passphrase, message.opened);
      }
    });
    helper.on('error', (error) => stop(() => reject(error)));
    helper.stdin.on('error', () => undefined);
    const exited = new Promise<void>((done) => helper.once('exit', () => done()));
    const read = new Promise<void>((done) => helper.stdout.once('close', () => done()));
    void Promise.all([exited, read]).then(() => {
      signal.removeEventListener('abort', aborted);
      (outcome ?? (() => resolve(opened)))();
    });
    // Unref'd once every listener is attached, since attaching one may ref a handle again.
    helper.unref();
    for (const stream of [helper.stdin, helper.stdout]) (stream as unknown as { unref?: () => void }).unref?.();
    helper.stdin.write(`${JSON.stringify(jobs)}\n`);
  });
}
