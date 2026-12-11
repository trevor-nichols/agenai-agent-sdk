// ------------------------------------------------------------------------------------------------
//    homeGuardCleanup.test.ts - The guard removes what it made at exit, guarded throughout, through nothing a test replaces
// ------------------------------------------------------------------------------------------------
// Each case runs a child Node process under the guard, behind a preload that makes `fs.rmSync` JavaScript that looks each step
// up on `fs` as it runs (Node 22's rimraf): lstat, then rmdir, and readdir with each entry in turn when the directory is not
// empty. The guard's own removal is no look into the account home; a lifetime wrapper a test installs on `fs` (as
// support/hostFault.ts and support/replayHost.ts do) is never called by it; a hook its removal does run still has every lookup
// it makes counted; and a symbolic link in the run root is removed as a link, its target kept.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const guard = fileURLToPath(new URL('./support/homeGuard.ts', import.meta.url));
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const DIAGNOSTIC = 'Tests looked into the account home code falls back to without HOME (checklist 12)';

const RIMRAF = `
  fs.rmSync = (path, options) => {
    const remove = (target) => {
      let entry;
      try { entry = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT' && options?.force) return; throw error; }
      if (!entry.isDirectory()) return fs.unlinkSync(target);
      try { return fs.rmdirSync(target); } catch (error) { if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error; }
      for (const name of fs.readdirSync(target)) remove(join(target, name));
      fs.rmdirSync(target);
    };
    remove(path);
  };`;

/** A throwaway folder for one case, with the preload (`early` runs before the guard loads) and a record of the child's paths. */
function scratch(t: test.TestContext, early = '') {
  const base = realpathSync(mkdtempSync('/tmp/agen-ai-guard-cleanup-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const preload = join(base, 'preload.mjs');
  writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import os from 'node:os';
    import { join } from 'node:path';${RIMRAF}${early}
    syncBuiltinESMExports();
    await import(${JSON.stringify(pathToFileURL(guard).href)});`);
  const record = join(base, 'paths.json');
  mkdirSync(join(base, 'own'));
  /** Runs `source` under the guard; with `own`, in a run root of its own (which holds its account home), else in an inherited one. */
  const run = (source: string, own: boolean) => spawnSync('/usr/bin/env', [...(own ? [`TMPDIR=${join(base, 'own')}`] : []),
    process.execPath, '--import', preload, '--input-type=module', '-e', `import { writeFileSync } from 'node:fs';
      import { tmpdir, userInfo } from 'node:os'; ${source}
      writeFileSync(${JSON.stringify(record)}, JSON.stringify({ root: tmpdir(), fallback: userInfo().homedir }));`],
  { cwd: packageRoot, env: process.env, encoding: 'utf8', timeout: 30_000 });
  const paths = () => JSON.parse(readFileSync(record, 'utf8')) as { root: string; fallback: string };
  return { base, run, paths };
}

test('the guard removing its own run root and account home at exit is no look, though Node\'s rmSync runs through the wrapped functions', (t) => {
  const { run, paths } = scratch(t);
  for (const own of [true, false]) {
    const result = run('', own);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stderr.includes(DIAGNOSTIC), result.stderr);
    assert.equal(existsSync(paths().fallback), false, 'the account home was removed');
    if (own) assert.equal(existsSync(paths().root), false, 'the run root was removed');
  }
});

test('a test\'s lifetime wrapper on lstatSync and readdirSync, installed after the guard as the host layers are, is never called by its removal', (t) => {
  const { run, paths } = scratch(t);
  const wrapped = run(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    let exiting = false;
    process.prependListener('exit', () => { exiting = true; });
    for (const name of ['lstatSync', 'readdirSync']) {
      const original = fs[name];
      fs[name] = function (...args) { if (exiting) fs.writeSync(2, 'wrapper ' + name + ' ' + args[0] + '\\n'); return Reflect.apply(original, this, args); };
    }
    syncBuiltinESMExports();`, true);
  assert.equal(wrapped.status, 0, wrapped.stderr);
  assert.ok(!wrapped.stderr.includes('wrapper '), wrapped.stderr);
  assert.equal(existsSync(paths().root), false, 'the run root was removed');
});

test('a hook on lstatSync the guard\'s removal runs (installed before the guard) is guarded throughout: its lookup in the account home fails', (t) => {
  const early = scratch(t, `
    let [exiting, busy] = [false, false];
    process.on('exit', () => { exiting = true; });
    const original = fs.lstatSync;
    fs.lstatSync = function (...args) {
      if (exiting && !busy) {
        busy = true;
        try { fs.statSync(join(os.userInfo().homedir, '.agen-ai-cleanup-probe')); } catch {} finally { busy = false; }
      }
      return Reflect.apply(original, this, args);
    };`);
  const hooked = early.run('', true);
  assert.notEqual(hooked.status, 0, 'the lookup during the removal went uncounted');
  assert.ok(hooked.stderr.includes(`${DIAGNOSTIC}:\n  statSync ${join(early.paths().fallback, '.agen-ai-cleanup-probe')}`), hooked.stderr);
});

test('a symbolic link in the run root to a directory elsewhere is removed as a link: its target and what it holds stay', (t) => {
  const { base, run, paths } = scratch(t);
  const target = join(base, 'target');
  mkdirSync(target);
  writeFileSync(join(target, 'kept.txt'), 'kept\n');
  const result = run(`import { symlinkSync } from 'node:fs'; import { join } from 'node:path';
    symlinkSync(${JSON.stringify(target)}, join(tmpdir(), 'linked'));`, true);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(paths().root), false, 'the run root was removed');
  assert.equal(readFileSync(join(target, 'kept.txt'), 'utf8'), 'kept\n');
});
