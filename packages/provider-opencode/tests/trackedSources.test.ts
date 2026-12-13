// ------------------------------------------------------------------------------------------------
//                trackedSources.test.ts - Every source file is one Git keeps, so a clean checkout runs - Node test
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));

function insideGit(): boolean {
  try {
    return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: packageRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true';
  } catch {
    return false;
  }
}

test('no file under src/ matches an ignore rule: the scripted OpenCode peer ships from a clean checkout', {
  skip: insideGit() ? false : 'Not a Git checkout.',
}, () => {
  const ignored = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--', 'src'], { cwd: packageRoot, encoding: 'utf8' });
  assert.deepEqual(ignored.split('\n').filter(Boolean), []);
});
