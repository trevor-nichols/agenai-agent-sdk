// @ts-check
// ------------------------------------------------------------------------------------------------
//                fixtureWorkspace.mjs - The recordings' /workspace, absent inside the fixture's scratch
// ------------------------------------------------------------------------------------------------

import processes from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The working directory the sanitized recordings and the default session input name. */
export const recordedWorkspace = '/workspace';
const key = Symbol.for('agenai.cursor.test.recordedWorkspace');

/**
 * The provider stats the session directory, reads its project MCP config and runs git there, so
 * every path under the recordings' /workspace reaches a stand-in that no test creates. A host with
 * its own /workspace never feeds a replay its files or repository.
 * @param {string} standIn
 */
export function mapRecordedWorkspace(standIn) {
  if (Reflect.has(globalThis, key)) return;
  Reflect.set(globalThis, key, standIn);
  /** @param {unknown} value */
  const map = (value) => {
    const path = value instanceof URL && value.protocol === 'file:' ? fileURLToPath(value) : value;
    if (typeof path !== 'string') return value;
    const offset = relative(recordedWorkspace, resolve(path));
    return offset.startsWith('..') || isAbsolute(offset) ? value : join(standIn, offset);
  };
  const twoPaths = new Set(['copyFile', 'cp', 'link', 'rename', 'symlink']);
  /** @param {object} owner @param {string} name @param {string} method */
  function wrap(owner, name, method) {
    const original = Reflect.get(owner, name);
    if (typeof original !== 'function') return;
    /** @param {Function} call */
    const mapped = (call) => /** @this {unknown} */ function (/** @type {unknown[]} */ ...args) {
      return Reflect.apply(call, this, [map(args[0]), twoPaths.has(method) ? map(args[1]) : args[1], ...args.slice(2)]);
    };
    const replacement = mapped(original);
    const native = Reflect.get(original, 'native');
    if (typeof native === 'function') Reflect.set(replacement, 'native', mapped(native));
    Reflect.set(owner, name, replacement);
  }
  for (const method of ['access', 'appendFile', 'chmod', 'chown', 'copyFile', 'cp', 'exists', 'lchmod', 'lchown', 'link',
    'lstat', 'lutimes', 'mkdir', 'open', 'openAsBlob', 'opendir', 'readFile', 'readdir', 'readlink', 'realpath', 'rename',
    'rm', 'rmdir', 'stat', 'statfs', 'symlink', 'truncate', 'unlink', 'utimes', 'watch', 'watchFile', 'unwatchFile',
    'writeFile']) {
    wrap(fs, method, method);
    wrap(fs, `${method}Sync`, method);
    wrap(fs.promises, method, method);
  }
  for (const method of ['createReadStream', 'createWriteStream']) wrap(fs, method, method);
  const childPrototype = processes.ChildProcess.prototype;
  const spawn = Reflect.get(childPrototype, 'spawn');
  Reflect.set(childPrototype, 'spawn', /** @this {object} */ function (/** @type {{ cwd?: unknown }} */ options) {
    return Reflect.apply(spawn, this, [{ ...options, cwd: map(options.cwd) }]);
  });
  for (const method of ['spawnSync', 'execFileSync', 'execSync']) {
    const call = Reflect.get(processes, method);
    Reflect.set(processes, method, /** @this {object} */ function (/** @type {unknown[]} */ ...args) {
      return Reflect.apply(call, this, args.map((arg) => arg && typeof arg === 'object' && !Array.isArray(arg) && 'cwd' in arg
        ? { ...arg, cwd: map(Reflect.get(arg, 'cwd')) } : arg));
    });
  }
  syncBuiltinESMExports();
}
