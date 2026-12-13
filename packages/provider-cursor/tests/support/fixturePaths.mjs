// @ts-check
import fs from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';

const { lstatSync, readlinkSync, realpathSync } = fs;
const resolveExisting = realpathSync.native;

/** @param {string} directory @param {string} file */
export function isWithin(directory, file) {
  const offset = relative(directory, file);
  return !isAbsolute(offset) && offset !== '..' && !offset.startsWith('../') && !offset.startsWith('..\\');
}

// Where resolution stops: a missing entry, a directory this process cannot search (macOS reports some as
// EPERM), a link loop or an overlong name. Any other error says nothing about the path and propagates.
const STOPPED = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG']);
const LINKS = 40;

/** @param {unknown} error */
function errorCode(error) {
  return Reflect.get(/** @type {object} */ (error), 'code');
}

/** @param {unknown} error */
function stopped(error) {
  if (!STOPPED.has(errorCode(error))) throw error;
}

/**
 * Where resolution stops, a link this process can still inspect is followed from its physical directory, at most
 * `LINKS` in all; past a link it cannot inspect, no process it starts can follow one, so the rest stays as written.
 * @param {string} file @param {{ left: number }} [links] @returns {string}
 */
export function physicalPath(file, links = { left: LINKS }) {
  const absolute = isAbsolute(file) ? file : process.cwd() + sep + file;
  try { return resolveExisting(absolute); }
  catch (error) { stopped(error); }
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  const entry = join(physicalPath(parent, links), basename(absolute));
  try {
    if (links.left > 0 && lstatSync(entry).isSymbolicLink()) {
      links.left -= 1;
      const target = readlinkSync(entry);
      return physicalPath(isAbsolute(target) ? target : dirname(entry) + sep + target, links);
    }
  } catch (error) { stopped(error); }
  return entry;
}

/** @param {string} accountHome @param {string | undefined} value @param {(path: string) => boolean} [isExempt] */
export function hasAccountEnvironmentPath(accountHome, value, isExempt) {
  if (!value) return false;
  const paths = value.split(delimiter);
  /** @param {string} path */
  function restricted(path) {
    if (!isAbsolute(path)) return false;
    const resolved = physicalPath(path);
    return isWithin(accountHome, resolved) && !isExempt?.(resolved);
  }
  if (paths.some(restricted)) return true;
  if (paths.length === 1 || !isAbsolute(value)) return false;
  // A literal path can contain the list delimiter. Skip the aggregate spelling
  // only if the filesystem cannot accept it as a single path.
  try { lstatSync(value); }
  catch (error) {
    if (errorCode(error) === 'ENAMETOOLONG') return false;
    stopped(error);
  }
  return restricted(value);
}
