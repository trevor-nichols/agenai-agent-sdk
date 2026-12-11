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

/** @param {unknown} error */
function missingPath(error) {
  const code = Reflect.get(/** @type {object} */ (error), 'code');
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** @param {string} file @returns {string} */
export function physicalPath(file) {
  const absolute = isAbsolute(file) ? file : process.cwd() + sep + file;
  try { return resolveExisting(absolute); }
  catch (error) {
    if (!missingPath(error)) throw error;
  }
  // Resolve a symlink even if its destination or the requested leaf is absent.
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  const directory = physicalPath(parent);
  try {
    if (lstatSync(absolute).isSymbolicLink()) {
      const target = readlinkSync(absolute);
      return physicalPath(isAbsolute(target) ? target : directory + sep + target);
    }
  } catch (error) {
    if (!missingPath(error)) throw error;
  }
  return join(directory, basename(absolute));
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
    if (Reflect.get(/** @type {object} */ (error), 'code') === 'ENAMETOOLONG') return false;
    if (!missingPath(error)) throw error;
  }
  return restricted(value);
}
