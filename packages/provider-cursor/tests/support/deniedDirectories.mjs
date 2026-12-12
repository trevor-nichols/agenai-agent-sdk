// @ts-check
// Loaded with --import before the fixture guards: every path below the directories named in
// AGEN_AI_CURSOR_DENIED_DIRECTORIES (a JSON array of physical paths) answers the guards' lookups as a mode-000
// directory answers an unprivileged process, so permission cases hold even for a process that bypasses permissions.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve, sep } from 'node:path';

/** @type {string[]} */
const denied = JSON.parse(process.env.AGEN_AI_CURSOR_DENIED_DIRECTORIES ?? '[]');
delete process.env.AGEN_AI_CURSOR_DENIED_DIRECTORIES;
/** @param {string} path */
const below = (path) => denied.some((directory) => path.startsWith(directory + sep));
/** @param {string} syscall @param {unknown} path */
function refusal(syscall, path) {
  return Object.assign(new Error(`EACCES: permission denied, ${syscall} '${String(path)}'`), { errno: -13, code: 'EACCES', syscall, path: String(path) });
}

const realpath = /** @type {(...args: any[]) => string | Buffer} */ (fs.realpathSync.native);
Reflect.set(fs.realpathSync, 'native', /** @param {fs.PathLike} path @param {...any} rest */ (path, ...rest) => {
  let found;
  try { found = realpath(path, ...rest); }
  catch (error) { throw below(resolve(String(path))) ? refusal('realpath', path) : error; }
  if (below(String(found))) throw refusal('realpath', path);
  return found;
});
for (const name of /** @type {const} */ (['lstatSync', 'readlinkSync'])) {
  const original = /** @type {(...args: any[]) => any} */ (fs[name]);
  Reflect.set(fs, name, /** @param {fs.PathLike} path @param {...any} rest */ (path, ...rest) => {
    if (below(resolve(String(path)))) throw refusal(name.replace(/Sync$/u, ''), path);
    return original(path, ...rest);
  });
}
syncBuiltinESMExports();
