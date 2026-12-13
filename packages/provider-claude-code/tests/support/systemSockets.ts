// ------------------------------------------------------------------------------------------------
//                systemSockets.ts - The unix sockets in the trees a Linux launch binds read-only (checklist 12)
// ------------------------------------------------------------------------------------------------
// A read-only bind still lets `connect()` reach a socket, so a launch whose bound trees hold one it did not create is refused
// (confinement.ts). The trees every launch binds read-only, the system's and the installs', are walked strictly at each launch: by
// `find`, in a process of its own within a deadline, across every filesystem mounted in them (bubblewrap binds a tree whole), through
// every entry, noting each socket and each directory this user can search but not list. Any failure `find` reports refuses the launch
// unless it is a loop or a directory this user is shown unable to search; a tree selected for binding that is gone refuses it too.
// The mount table is read before and after the walk: a change to the mounts in the trees refuses the launch, and each mount point in
// them is looked up, since a socket mounted over a file keeps the listed type of the file beneath. Each socket a strict walk finds is
// refused at every later launch binding its tree until a lookup shows it gone, whatever else refused the launch that found it. Strict
// walks run on Linux alone, where `find` is GNU's (`-printf`, `-readable`); macOS's walks are BSD `find`'s.

import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { accessSync, constants, lstatSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** How long one walk may take: the system's trees as confinement.ts loads, possibly from a cold disk, and at a launch, warm. */
export const WALK_MS = { loading: 600_000, launch: 60_000 } as const;
/** `find`, which names itself so in what it reports (`/usr/bin/find: '<path>': <failure>`). */
const FIND = '/usr/bin/find';
const DENIED = /^\/usr\/bin\/find: '([^']*)': Permission denied$/u;
const LOOP = /^\/usr\/bin\/find: File system loop detected; '[^']*' is part of the same file system loop as '[^']*'\.$/u;
/** Where a strict walk stops besides a socket: a directory this user can search but not list, in which a socket would be reached by name. */
const UNLISTED = ['-o', '-type', 'd', '!', '-readable', '-executable'];

/** Runs `find` with `args` within `within` ms. */
export type Find = (args: readonly string[], within: number) => SpawnSyncReturns<string>;
const find: Find = (args, within) => spawnSync(FIND, args, { encoding: 'utf8', timeout: within, env: { ...process.env, LC_ALL: 'C' } });
/** The sockets strict walks have found. */
const remembered = new Set<string>();

interface Walk {
  /** Only the filesystems of the paths themselves. */
  readonly xdev?: boolean;
  /** 0: the paths themselves, each looked up rather than listed. */
  readonly depth?: 0;
  readonly within?: number;
  /** Refuse the launch at a directory this user can search but not list, and at any failure it cannot account for. */
  readonly strict?: boolean;
  readonly run?: Find;
}

/** Whether a path `find` was denied is one this user cannot search: a directory it cannot search, or an entry in one. */
function unsearchable(path: string): boolean {
  let directory = path;
  try {
    if (!lstatSync(path).isDirectory()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') return false;
    directory = dirname(path);
  }
  try {
    accessSync(directory, constants.X_OK);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EACCES';
  }
}

/**
 * The first unix socket `find` finds under `paths` within `within` ms: by the type a directory's listing gives, or by a lookup where the
 * listing gives none and at `depth` 0. Any walk but a strict one does not look into a directory it cannot list and stops at its first
 * socket; a strict one walks every entry and remembers each socket it finds.
 */
export function socketUnder(paths: readonly string[], { xdev = true, depth, within = WALK_MS.launch, strict = false, run = find }: Walk = {}): string | undefined {
  if (paths.length === 0) return undefined;
  const found = run([...paths, ...(depth === 0 ? ['-maxdepth', '0'] : []), ...(xdev ? ['-xdev'] : []),
    ...(strict ? ['(', '-type', 's', ...UNLISTED, ')', '-printf', '%y %p\\0'] : ['-type', 's', '-print', '-quit'])], within);
  if (found.error || found.signal) {
    throw new Error(`Could not look for unix sockets under ${paths.join(', ')} within ${within} ms (${found.error?.message ?? found.signal}): the launch is refused.`);
  }
  if (!strict) return found.stdout.split('\n')[0] || undefined;
  const entries = found.stdout.split('\0').filter(Boolean).map((entry) => ({ kind: entry[0], path: entry.slice(2) }));
  const sockets = entries.filter(({ kind }) => kind === 's').map(({ path }) => path);
  for (const socket of sockets) remembered.add(socket);
  if (sockets.length > 0) return sockets[0];
  const unlisted = entries.find(({ kind }) => kind === 'd')?.path;
  if (unlisted !== undefined) throw new Error(`A directory in a tree bound for the launch can be searched but not listed (${unlisted}): the launch is refused.`);
  const failures = found.stderr.split('\n').filter(Boolean).filter((line) => {
    const denied = DENIED.exec(line)?.[1];
    return !LOOP.test(line) && !(denied !== undefined && unsearchable(denied));
  });
  if (failures.length > 0 || (found.status !== 0 && found.stderr.trim() === '')) {
    throw new Error(`Could not look for unix sockets under ${paths.join(', ')} (${failures.join('; ') || `find exited ${found.status}`}): the launch is refused.`);
  }
  return undefined;
}

/** A mount table record (proc(5)): IDs, device, root, mount point, options, optional fields, the separator, filesystem type, source, super options. */
const RECORD = /^(\d+ \d+ \d+:\d+ (\S+) (\/\S*)) \S+(?: \S+)*? - (\S+) \S* \S+$/u;
/** A namespace mount's root (`net:[4026532767]`): the one root that is no path. */
const NAMESPACE = /^[a-z_]+:\[\d+\]$/u;

/** A mount: its identity and place (IDs, device, root, mount point) and its mount point, octal escapes undone. */
interface Mount { readonly key: string; readonly point: string }

/** Every mount the mount table lists (`/proc/self/mountinfo`). A table that cannot be read, or holds no root mount, refuses the launch. */
function mounts(table: () => string): Mount[] {
  let records: string[];
  try {
    records = table().split('\n').filter(Boolean);
  } catch (error) {
    throw new Error(`Could not read the mount table (/proc/self/mountinfo: ${(error as Error).message}): the launch is refused.`);
  }
  const parsed = records.map((record) => RECORD.exec(record));
  const malformed = records.find((record, index) => {
    const fields = parsed[index];
    return !fields || !(fields[4] === 'nsfs' ? NAMESPACE.test(fields[2]!) : fields[2]!.startsWith('/'));
  });
  const reason = records.length === 0 ? 'no mount' : malformed !== undefined ? `a malformed record: ${malformed}`
    : parsed.some((fields) => fields![3] === '/') ? undefined : 'no root mount';
  if (reason) throw new Error(`Could not read the mount table (/proc/self/mountinfo: ${reason}): the launch is refused.`);
  return parsed.map((fields) => ({ key: fields![1]!,
    point: fields![3]!.replace(/\\([0-7]{3})/gu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8))) }));
}

/**
 * The first unix socket in the trees every launch binds read-only, `shared` (the system's and the installs'), walked strictly (above).
 * The mounts in the trees, the trees themselves included, must be the same, in identity and place, after the walk as before it; then
 * each one under a tree is looked up. `table` reads the mount table and `run` runs `find`.
 */
export function sharedSocket(shared: readonly string[], within: number = WALK_MS.launch,
  table = () => readFileSync('/proc/self/mountinfo', 'utf8'), run: Find = find): string | undefined {
  const inShared = ({ point }: Mount) => shared.some((tree) => point === tree || point.startsWith(`${tree}/`));
  const before = mounts(table).filter(inShared);
  const walked = socketUnder(shared, { xdev: false, within, strict: true, run });
  if (walked !== undefined) return walked;
  const after = mounts(table).filter(inShared);
  const [was, is] = [new Set(before.map(({ key }) => key)), new Set(after.map(({ key }) => key))];
  const changed = [...before.filter(({ key }) => !is.has(key)), ...after.filter(({ key }) => !was.has(key))].map(({ point }) => point);
  if (changed.length > 0) {
    throw new Error(`The mounts in the trees bound for the launch changed while they were walked (${[...new Set(changed)].join(', ')}): the launch is refused.`);
  }
  return socketUnder(after.map(({ point }) => point).filter((point) => !shared.includes(point)), { xdev: false, depth: 0, within, strict: true, run });
}

/** A socket a strict walk found in one of `trees` that a lookup does not show gone. */
export function rememberedSocket(trees: readonly string[]): string | undefined {
  for (const socket of remembered) {
    if (!trees.some((tree) => socket === tree || socket.startsWith(`${tree}/`))) continue;
    try {
      if (lstatSync(socket).isSocket()) return socket;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return socket;
    }
    remembered.delete(socket);
  }
  return undefined;
}
