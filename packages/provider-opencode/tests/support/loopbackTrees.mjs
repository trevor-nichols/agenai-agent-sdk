// ------------------------------------------------------------------------------------------------
//                loopbackTrees.mjs - The sockets in the trees a loopback launch binds, and the system paths as they are, read as bwrap binds them (item 12)
// ------------------------------------------------------------------------------------------------

// Plain JavaScript, run by the loopback launcher in a child process with no preload: the home guard answers `/etc` from a
// throwaway root, and a launch is judged by the trees bwrap binds.

import { accessSync, constants, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

/** This machine's file system and mount table, as the walk reads them. */
export const MACHINE = Object.freeze({
  lstat: (path) => lstatSync(path),
  list: (path) => readdirSync(path, { withFileTypes: true }),
  names: (path) => readdirSync(path),
  readlink: (path) => readlinkSync(path),
  realpath: (path) => realpathSync(path),
  search: (path) => accessSync(path, constants.X_OK),
  mountTable: () => readFileSync('/proc/self/mountinfo', 'utf8'),
});

/** Not there: a root that may not exist, or an entry gone since its directory was listed. */
const ABSENT = new Set(['ENOENT', 'ENOTDIR']);
/** Denied to this user, so to the launch, which runs as this user. */
const DENIED = new Set(['EACCES', 'EPERM']);
const message = (error) => (error instanceof Error ? error.message : String(error));

/** `path`'s lookup, or undefined where it is absent or a directory above it cannot be searched; any other error names it. */
function attempt(fs, path) {
  try {
    return fs.lstat(path);
  } catch (error) {
    if (ABSENT.has(error?.code) || DENIED.has(error?.code)) return undefined;
    throw new Error(`${path}: ${message(error)}`);
  }
}

/** Whether this user can search `dir`, and so reach a name in it whatever its listing says. */
function searchable(fs, dir) {
  try {
    fs.search(dir);
    return true;
  } catch (error) {
    if (ABSENT.has(error?.code) || DENIED.has(error?.code)) return false;
    throw new Error(`${dir}: ${message(error)}`);
  }
}

/**
 * Each mount point of `fs`'s table, with the mounts at it (ID, device, root). A socket mounted over a file shows only to a
 * lookup, which only this table calls for, so a table that cannot be read, is empty, holds a line that is no whole mount
 * record (`ID PARENT MAJOR:MINOR ROOT POINT OPTIONS [TAGS...] - TYPE SOURCE OPTIONS`, ROOT absolute or, for an `nsfs`
 * mount, a namespace such as `net:[4026532767]`) or names no root throws.
 */
export function mountPoints(fs) {
  let table;
  try {
    table = fs.mountTable();
  } catch (error) {
    throw new Error(`the mount table could not be read (${message(error)})`);
  }
  const lines = table.split('\n').filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error('the mount table is empty');
  const points = new Map();
  for (const [at, line] of lines.entries()) {
    const fields = line.split(' ');
    const separator = fields.indexOf('-', 6);
    const rooted = fields[3]?.startsWith('/') || (fields[separator + 1] === 'nsfs' && /^[a-z_]+:\[\d+\]$/u.test(fields[3]));
    const whole = separator >= 6 && fields.length === separator + 4 && fields.every((field) => field.length > 0)
      && /^\d+$/u.test(fields[0]) && /^\d+$/u.test(fields[1]) && /^\d+:\d+$/u.test(fields[2]) && rooted && fields[4].startsWith('/');
    if (!whole) throw new Error(`line ${at + 1} of the mount table is no mount record: ${JSON.stringify(line.slice(0, 160))}`);
    const point = fields[4].replace(/\\([0-7]{3})/gu, (_, code) => String.fromCharCode(Number.parseInt(code, 8)));
    points.set(point, `${points.get(point) ?? ''}|${fields[0]} ${fields[2]} ${fields[3]}`);
  }
  if (!points.has('/')) throw new Error('the mount table names no root mount');
  return points;
}

/**
 * Throws where a mount at or under one of `roots` came, went or was replaced since `before` was read: the walk may have
 * read a directory before a socket was mounted in it, and taken that socket's placeholder for a file.
 */
function mountsUnchanged(fs, before, roots) {
  if (roots.length === 0) return;
  const after = mountPoints(fs);
  const under = (point) => roots.some((root) => point === root || point.startsWith(`${root}/`));
  const moved = [...new Set([...before.keys(), ...after.keys()])].find((point) => under(point) && before.get(point) !== after.get(point));
  if (moved !== undefined) throw new Error(`the mount at ${moved} changed while the walk read it`);
}

/**
 * A denied listing or lookup in `at`: nothing reachable where this user cannot search `at`, as `/etc/ssl/private` on
 * Ubuntu; where it can, a socket in `at` is reachable by its name, so the walk ends, naming `path`.
 */
function denied(fs, at, path, error) {
  if (searchable(fs, at)) throw new Error(`${path}: ${message(error)}, though ${at} can be searched, so a socket in it could be reached by its name`);
}

/** A directory's names, by a listing without types: none where it is gone, or denied and out of reach. */
function names(fs, at) {
  try {
    return fs.names(at);
  } catch (error) {
    if (ABSENT.has(error?.code)) return [];
    if (DENIED.has(error?.code)) { denied(fs, at, at, error); return []; }
    throw new Error(`${at}: ${message(error)}`);
  }
}

/** One entry of `at` by its own lookup, or undefined where it is gone, or denied and out of reach. */
function lookup(fs, at, name) {
  const path = join(at, name);
  try {
    return fs.lstat(path);
  } catch (error) {
    if (ABSENT.has(error?.code)) return undefined;
    if (DENIED.has(error?.code)) { denied(fs, at, path, error); return undefined; }
    throw new Error(`${path}: ${message(error)}`);
  }
}

const typeOf = (entry) => (entry.isDirectory() ? 'a directory' : entry.isFile() ? 'a file' : entry.isSocket() ? 'a socket'
  : entry.isSymbolicLink() ? 'a link' : 'another kind');

/**
 * Throws where an entry of `at` taken from its listing (`listed`, each reached after the walk had looked up or descended
 * into an earlier one) is of another type now, or where `at` cannot be listed again: the base looked each entry up as it
 * reached it.
 */
function unchanged(fs, at, listed) {
  let now;
  try {
    now = new Map(fs.list(at).map((entry) => [entry.name, typeOf(entry)]));
  } catch (error) {
    throw new Error(`${at} could not be listed again after the walk read the entries before some of its own (${message(error)})`);
  }
  const changed = listed.find((entry) => now.has(entry.name) && now.get(entry.name) !== typeOf(entry));
  if (changed !== undefined) {
    throw new Error(`${join(at, changed.name)} is ${now.get(changed.name)} now, but was ${typeOf(changed)} when ${at} was listed, before the walk read the entries ahead of it`);
  }
}

/**
 * Adds every socket at or under `at` (its type `type`) to `found`, no link followed: one read a directory, not a stat an
 * entry. A mount point, and each entry of a directory that cannot be listed with types, is looked up as the walk reaches
 * it; an entry taken from the listing after the walk has looked up or descended into an earlier one is checked against a
 * second listing before the walk leaves the directory.
 */
function visit(fs, mounts, at, type, found) {
  if (type.isSocket()) found.push(at);
  if (!type.isDirectory()) return;
  const typed = (() => { try { return fs.list(at); } catch { return undefined; } })();
  const pending = typed === undefined ? names(fs, at).map((name) => [name, undefined])
    : typed.map((entry) => [entry.name, mounts.has(join(at, entry.name)) ? undefined : entry]);
  const late = [];
  let touched = false;
  for (const [name, listed] of pending) {
    if (listed !== undefined && touched) late.push(listed);
    const entry = listed ?? lookup(fs, at, name);
    touched ||= listed === undefined;
    if (entry === undefined) continue;
    visit(fs, mounts, join(at, name), entry, found);
    touched ||= entry.isDirectory();
  }
  if (late.length > 0) unchanged(fs, at, late);
}

/** A path's kind, from its own lookup: a link with its target, a directory, a file, a socket, or another kind. */
function kind(fs, path, type) {
  if (type.isSymbolicLink()) {
    try { return { kind: 'link', link: fs.readlink(path) }; } catch (error) { throw new Error(`${path}: ${message(error)}`); }
  }
  return { kind: type.isDirectory() ? 'directory' : type.isFile() ? 'file' : type.isSocket() ? 'socket' : 'other' };
}

/** `path`'s own lookup, or undefined where it is absent; any other error names it. */
function root(fs, path) {
  try {
    return fs.lstat(path);
  } catch (error) {
    if (ABSENT.has(error?.code)) return undefined;
    throw new Error(`${path}: ${message(error)}`);
  }
}

/**
 * The walk of the system trees, whole: each of `paths` as it is, and every socket in the trees of `walked` (each read from
 * that same lookup of its root, a socket at a root included). Throws, naming the path and error, for anything but an
 * absent or unreachable entry, for a mount table it cannot use, and for a mount in a tree it read that changed while it
 * read: nothing partial is an answer.
 */
export function walkSystem(fs, paths, walked) {
  const mounts = mountPoints(fs);
  const [view, read, scanned, sockets] = [{}, [], [], []];
  for (const path of paths) {
    const type = root(fs, path);
    view[path] = type === undefined ? { kind: 'absent' } : kind(fs, path, type);
    if (type === undefined || !walked.includes(path)) continue;
    scanned.push(path);
    if (type.isDirectory()) read.push(path);
    visit(fs, mounts, path, type, sockets);
  }
  mountsUnchanged(fs, mounts, scanned);
  return { view, walked: read, sockets };
}

/**
 * Every socket at or under `at` (its own lookup `type`) as the base's `socketsIn` found them: each entry by a lookup of its
 * path as spelled, which follows a link above it as a bind does and finds a socket mounted over a file. No link at an entry
 * is followed and no mount table is read.
 */
function walkTree(fs, at, type, found) {
  if (type.isSocket()) found.push(at);
  if (!type.isDirectory()) return;
  for (const name of names(fs, at)) {
    const entry = lookup(fs, at, name);
    if (entry !== undefined) walkTree(fs, join(at, name), entry, found);
  }
}

/** Where `tree`, which the launch resolved to itself, resolves now if not to itself: bwrap binds what it resolves to. */
function moved(fs, tree) {
  let now;
  try {
    now = fs.realpath(tree);
  } catch (error) {
    return `${tree} no longer resolves (${message(error)})`;
  }
  return now === tree ? undefined : `${tree} resolves to ${now}`;
}

/**
 * A launch's own check, as it starts: every socket in `trees` (small, each resolved by the launch to itself), walked entry
 * by entry as the base walked them, then each of `paths` as it is. Where no socket refuses the launch, a tree that does not
 * resolve to itself when the walk reaches it, or when it ends, does.
 */
export function checkLaunch(fs, trees, paths) {
  const [visited, changes, sockets] = [[], [], []];
  for (const tree of trees) {
    const type = attempt(fs, tree);
    if (type === undefined) continue;
    visited.push(tree);
    changes.push(moved(fs, tree));
    walkTree(fs, tree, type, sockets);
  }
  const change = [...changes, ...visited.map((tree) => moved(fs, tree))].find((described) => described !== undefined);
  if (change !== undefined && sockets.length === 0) throw new Error(`${change}, not to itself as when the launch resolved it`);
  const view = {};
  for (const path of paths) {
    const type = root(fs, path);
    view[path] = type === undefined ? { kind: 'absent' } : kind(fs, path, type);
  }
  return { view, sockets };
}

/** Writes `run()`'s answer, or why it failed, as one JSON line: the child's whole output. */
export function report(run) {
  let answer;
  try { answer = run(); } catch (error) { answer = { error: message(error) }; }
  process.stdout.write(JSON.stringify(answer));
}
