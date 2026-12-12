// ------------------------------------------------------------------------------------------------
//                loopbackSystem.ts - The loopback launcher's checks of what it binds, by lookups the home guard does not answer (item 12) - Dependencies: loopbackTrees
// ------------------------------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';

/** Linux: the system a child runs on, read-only; a merged-`/usr` link is made again as the link it is. */
export const SYSTEM = Object.freeze(['/usr', '/etc', '/sys', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32']);
/** A container's own mounts over files in `/etc` (Docker's `hosts`, `resolv.conf` and `hostname`), each bound again. */
export const ETC_FILES = Object.freeze(['/etc/hosts', '/etc/resolv.conf', '/etc/hostname']);

/** A system path as a lookup the home guard does not answer finds it: absent, a link with its target, or its kind. */
export interface HostPath {
  readonly kind: 'absent' | 'link' | 'directory' | 'file' | 'socket' | 'other';
  readonly link?: string;
}
export type HostView = Readonly<Record<string, HostPath>>;
/** The system trees' walk: the system paths as it found them, the trees it read, and every socket in them. */
export interface SystemWalk {
  readonly view: HostView;
  readonly walked: readonly string[];
  readonly sockets: readonly string[];
}

/** The system paths a launch binds or makes as links, and of them the trees walked for sockets: all but `/sys`, as a kernel's holds none. */
const PATHS = [...SYSTEM, ...ETC_FILES];
const WALKED = SYSTEM.filter((path) => path !== '/sys');
/** The first launch's walk, in that launch's test as the base's was: under the launcher tests' 30 s budgets, so it fails as itself. */
const WALK_MS = 25_000;
/** A launch's own check as it starts: its own trees, and the system paths. */
const CHECK_MS = 10_000;
/** Load's warm-up of the same walk: three times the 203 s GitHub's runners took for the base's walk on a cold disk. */
const WARM_MS = 600_000;
const TREES = new URL('./loopbackTrees.mjs', import.meta.url).href;
const WALK = `walkSystem(MACHINE, ${JSON.stringify(PATHS)}, ${JSON.stringify(WALKED)})`;
/** `call`, of `loopbackTrees.mjs`, in a child process with no preload: this process's home guard answers `/etc` from a throwaway root. */
const child = (call: string, options: Parameters<typeof spawnSync>[2]) => spawnSync(process.execPath, ['--input-type=module', '-e',
  `import { MACHINE, checkLaunch, report, walkSystem } from ${JSON.stringify(TREES)};\nreport(() => ${call});`],
{ env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR }, killSignal: 'SIGKILL', ...options });

/**
 * Load's warm-up: the first launch's walk, taken as this module loads and never read, so that the first launch's walk, which
 * is in its test's time, finds the kernel's caches warm. A cold walk of a million entries took 2.6 s here, 5.8 s three at
 * once, against 1.6 s and 1.8 s warm; GitHub's runners took 190-203 s cold for the base's walk, against 10 s warm. It
 * refuses nothing: whatever it meets is the first launch's walk's to find. Only a warm-up that ran out of time or did not
 * exit cleanly says so, in one line.
 */
if (process.platform === 'linux') {
  const warm = child(WALK, { stdio: 'ignore', timeout: WARM_MS });
  const why = (warm.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ? `did not finish within ${WARM_MS / 1000} s`
    : warm.error !== undefined ? `could not run (${warm.error.message})` : warm.signal !== null ? `was ended by ${warm.signal}`
      : warm.status !== 0 ? `exited with status ${warm.status}` : undefined;
  if (why !== undefined) process.stderr.write(`Load's warm-up walk of the system trees a loopback launch binds ${why}; the first launch walks them itself.\n`);
}

/** `call` in that child within `budgetMs`. Refuses the launch, naming `scan`, when it does not finish in time or fails. */
function unguarded<T>(scan: string, budgetMs: number, call: string): T {
  const run = child(call, { encoding: 'utf8', timeout: budgetMs, maxBuffer: 64 * 1024 * 1024 });
  if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new Error(`No loopback-only launch: ${scan} did not finish within ${budgetMs / 1000} s.`);
  }
  const reply = (run.status === 0 ? JSON.parse(String(run.stdout)) : { error: (String(run.stderr ?? '') || String(run.error)).trim() }) as T & { error?: string };
  if (reply.error !== undefined) throw new Error(`No loopback-only launch: ${scan} failed: ${reply.error}.`);
  return reply;
}

/** This process's first complete walk of the system trees, kept for its later launches as the base kept its own; one that failed is not kept. */
let walk: SystemWalk | undefined;
/** The system trees' walk, taken whole at this process's first launch. */
export const systemWalk = (): SystemWalk => walk ??= unguarded<SystemWalk>('Walking the system trees a loopback launch binds', WALK_MS, WALK);
/** The system paths as they are now. */
export const systemPaths = (): HostView => unguarded<{ view: HostView }>('Reading the system paths a loopback launch binds', CHECK_MS,
  `checkLaunch(MACHINE, [], ${JSON.stringify(PATHS)})`).view;

const said = (path: HostPath | undefined) => (path === undefined ? 'unknown' : path.kind === 'link' ? `a link to ${path.link}`
  : path.kind === 'absent' ? 'absent' : `a ${path.kind}`);
/** The first system path that is not as the walk found it, described: a root or link changed since, which the walk does not cover. */
export function changedSince(walked: HostView, now: HostView): string | undefined {
  const path = PATHS.find((at) => said(walked[at]) !== said(now[at]));
  return path === undefined ? undefined : `${path} is ${said(now[path])}, but was ${said(walked[path])} when the system trees were walked`;
}

/**
 * The bound trees: the system's as this process's first launch walked them, then, as this launch starts, `trees` (its own)
 * read whole and the system paths, which must be as that walk found them. Refuses a launch any of them holds a socket in
 * (the launch made none of them), or that cannot be checked; returns the system paths for the launch's binds.
 */
export function checked(trees: readonly string[]): HostView {
  const system = systemWalk();
  const own = unguarded<{ view: HostView; sockets: readonly string[] }>('Checking a loopback launch\'s own trees', CHECK_MS,
    `checkLaunch(MACHINE, ${JSON.stringify([...new Set(trees)])}, ${JSON.stringify(PATHS)})`);
  const found = [...system.sockets, ...own.sockets];
  if (found.length > 0) throw new Error(`No loopback-only launch: ${found.slice(0, 3).join(', ')} would be in reach, a socket the launch did not create.`);
  const changed = changedSince(system.view, own.view);
  if (changed !== undefined) throw new Error(`No loopback-only launch: ${changed}.`);
  return own.view;
}
