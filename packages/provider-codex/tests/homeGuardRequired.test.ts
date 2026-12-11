// ------------------------------------------------------------------------------------------------
//                homeGuardRequired.test.ts - A runner that leaves out the home guard fails every test file - Dependencies: requireHomeGuard
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const TESTS = join(PACKAGE, 'tests');
const IMPORT = /(?:from|import)\s+['"](\.[^'"]+)['"]/gu;

/** Whether `file` imports `requireHomeGuard.ts`, itself or through the test modules it imports. */
function reachesGuard(file: string, seen = new Set<string>()): boolean {
  if (file.endsWith('/requireHomeGuard.ts')) return true;
  if (seen.has(file) || !file.startsWith(TESTS) || !existsSync(file)) return false;
  seen.add(file);
  return [...readFileSync(file, 'utf8').matchAll(IMPORT)].some(([, spec]) => {
    const target = resolve(dirname(file), spec!);
    return [target.replace(/\.js$/u, '.ts'), `${target}.ts`].some((candidate) => reachesGuard(candidate, seen));
  });
}

test('every test file loads requireHomeGuard, so each one fails under a runner that leaves out homeGuard.mjs', () => {
  const files = readdirSync(TESTS).filter((name) => name.endsWith('.test.ts'));
  assert.deepEqual(files.filter((name) => !reachesGuard(join(TESTS, name))), []);
});

test('every live test file loads requireHomeGuard too, but the logged-in one, which requires it off its harness-login route', () => {
  const live = join(TESTS, 'live');
  const files = readdirSync(live).filter((name) => name.endsWith('.live.test.ts'));
  assert.deepEqual(files.filter((name) => !reachesGuard(join(live, name))), ['codexLive.live.test.ts']);
  assert.match(readFileSync(join(live, 'codexLive.live.test.ts'), 'utf8'), /^if \(routes !== 'harness-login'\) requireCodexHomeGuard\(\);$/mu);
});

test('a test file started without --import ./tests/support/homeGuard.mjs fails before any test runs', async () => {
  // A runner of its own, not a test nested in this one.
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  const run = promisify(execFile)(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', 'tests/deadline.test.ts'], { cwd: PACKAGE, env, timeout: 60_000 });
  const failed = await run.then(() => undefined, (error: { code?: number; stdout?: string }) => error);
  assert.ok(failed && failed.code !== 0 && /Load tests\/support\/homeGuard\.mjs with --import before tsx/u.test(failed.stdout ?? ''), JSON.stringify(failed?.stdout?.slice(0, 400)));
});
