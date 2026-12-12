// ------------------------------------------------------------------------------------------------
//                binary.test.ts - Resolve an executable through the supplied PATH
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import { resolveHarnessBinary } from '../../src/node/index.js';

test('an executable absolute override wins and unusable paths fall back to the first executable on PATH', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'provider-kit-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = ['first', 'second', 'third'].map((name) => join(root, name));
  await Promise.all(directories.map((directory) => mkdir(directory)));
  const [first, second, third] = directories.map((directory) => join(directory, 'harness'));
  assert.ok(first && second && third);
  await Promise.all([first, second, third].map((path) => writeFile(path, '#!/bin/sh\n')));
  await Promise.all([chmod(first, 0o600), chmod(second, 0o700), chmod(third, 0o700)]);
  const input = { command: 'harness', env: { PATH: directories.join(delimiter) } };
  assert.equal(resolveHarnessBinary({ ...input, binaryPath: third }), third);
  assert.equal(resolveHarnessBinary({ ...input, binaryPath: first }), second);
  assert.equal(resolveHarnessBinary({ ...input, binaryPath: 'relative/path' }), second);
  assert.equal(resolveHarnessBinary({ ...input, command: 'missing' }), null);
});
