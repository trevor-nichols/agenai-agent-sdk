// ------------------------------------------------------------------------------------------------
//                processTable.test.ts - A process table that cannot be read never stops a group's end (checklist 10)
// ------------------------------------------------------------------------------------------------
// On a crowded machine `ps` can time out or fail to start. Ending a process group lists its members from
// the process table (ps on macOS, /proc on Linux); a table that cannot be read must leave the group's
// own signal to end it, and the call must still settle: before, the error escaped and an auth command
// whose group was being ended never settled. Both readers fail here, patched before the module loads.

import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';

const execFile = childProcess.execFile;
childProcess.execFile = ((file: string, ...rest: unknown[]) => {
  if (file !== '/bin/ps') return Reflect.apply(execFile, childProcess, [file, ...rest]);
  const callback = rest.find((arg) => typeof arg === 'function') as ((error: Error) => void) | undefined;
  process.nextTick(() => callback?.(Object.assign(new Error('spawn /bin/ps EAGAIN'), { code: 'EAGAIN' })));
  return undefined as never;
}) as typeof childProcess.execFile;
const readdir = fsPromises.readdir;
fsPromises.readdir = (async (path: unknown, ...rest: unknown[]) => {
  if (path === '/proc') throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
  return Reflect.apply(readdir, fsPromises, [path, ...rest]);
}) as typeof fsPromises.readdir;
syncBuiltinESMExports();
const { killClaudeCodeProcessGroup, endClaudeCodeProcessGroup } = await import('../src/node/session/process.js');

for (const [name, end] of [['killed', killClaudeCodeProcessGroup], ['ended', endClaudeCodeProcessGroup]] as const) {
  test(`a group is ${name} by its own signal, and the call settles, while the process table cannot be read`, { timeout: 30_000 }, async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { detached: true, stdio: 'ignore' });
    await new Promise<void>((resolve) => child.once('spawn', () => resolve()));
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const outcome = await Promise.resolve(end(child.pid!)).then((value) => value ?? 'settled', (error: Error) => error.message);
    assert.ok(outcome === true || outcome === 'settled', `the call settled with the group gone, not ${String(outcome)}`);
    await exited;
    assert.throws(() => process.kill(-child.pid!, 0), { code: 'ESRCH' });
  });
}
