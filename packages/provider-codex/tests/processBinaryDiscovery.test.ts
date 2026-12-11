// ------------------------------------------------------------------------------------------------
//                processBinaryDiscovery.test.ts - Codex is found on the child's PATH as execvp finds it - Dependencies: processInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { codexSessionInput } from './support/codexHarness.js';
import { createCodexProcessInstance } from './support/processInstance.js';

async function installCodex(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'codex');
  await writeFile(path, '#!/bin/sh\nexit 0\n');
  await chmod(path, 0o755);
  return path;
}

test('relative and empty PATH entries are searched from each Codex process\'s own working directory', async (t) => {
  const sessionDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-session-cwd-')));
  t.after(() => rm(sessionDirectory, { recursive: true, force: true }));
  const codex = await createCodexProcessInstance(t, { discover: true, configuration: { env: { PATH: 'bin::/nonexistent/codex-bin' } } });
  const catalogCodex = await installCodex(join(codex.workingDirectory, 'bin'));
  const sessionCodex = await installCodex(sessionDirectory);

  const session = await codex.instance.adapter.createSession(codexSessionInput({ workingDirectory: sessionDirectory }));
  await session.close({ reason: 'other' });

  // The session's own configuration is read in its directory before its process starts.
  assert.deepEqual(codex.spawned.map(({ purpose, command }) => [purpose, command]),
    [['probe', catalogCodex], ['probe', sessionCodex], ['session', sessionCodex]]);
  assert.deepEqual(codex.diagnostics, []);
});
