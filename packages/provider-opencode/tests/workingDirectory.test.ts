// ------------------------------------------------------------------------------------------------
//                workingDirectory.test.ts - Each session runs OpenCode in its own existing, canonical directory
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { OPENCODE_PROVIDER_KEY } from '../src/index.js';
import { writeScriptedOpenCodeExecutable } from '../src/testing/index.js';
import {
  createOpenCodeHarness,
  openCodeSelectedConfiguration,
  OPENCODE_TEST_INSTANCE,
  OPENCODE_TEST_SESSION_ID,
} from './support/harness.js';
import { openCodeTestDriver } from './support/openCodeDriver.js';

test('a relative or missing working directory fails with its reason code before OpenCode runs', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-')));
  const scripted = writeScriptedOpenCodeExecutable({ directory: root, scenario: { events: ['native-turn'] } });
  writeFileSync(join(root, 'notes.md'), 'not a directory\n');
  // The runtime's validating adapter refuses a relative path itself, so the provider's own check is reached unvalidated.
  const instance = await openCodeTestDriver().materialize({ providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE,
    driverConfiguration: { binaryPath: scripted.binaryPath, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root } } });
  try {
    for (const [workingDirectory, reasonCode] of [
      ['.', 'opencode_working_directory_invalid'],
      [join(root, 'missing'), 'opencode_working_directory_unavailable'],
      [join(root, 'notes.md'), 'opencode_working_directory_unavailable'],
    ] as const) {
      await assert.rejects(async () => instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory,
        configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined }), { name: 'OpenCodeLaunchError', reasonCode }, workingDirectory);
    }
    assert.deepEqual(scripted.requests(), [], 'neither `opencode --version` nor `opencode serve` ran');
  } finally {
    await instance.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('two sessions in two directories each run OpenCode in their own directory\'s real path', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'] });
  try {
    const [alpha, beta, betaLink] = ['alpha', 'beta', 'beta-link'].map((name) => join(harness.root, name)) as [string, string, string];
    mkdirSync(alpha);
    mkdirSync(beta);
    symlinkSync(beta, betaLink);
    await harness.createSession(undefined, alpha);
    await harness.createSession(undefined, betaLink);
    assert.deepEqual(harness.requests().filter((entry) => entry.kind === 'launch').map((entry) => entry.cwd), [alpha, beta]);
    assert.deepEqual(harness.requests().filter((entry) => entry.method === 'POST' && entry.path === '/api/session')
      .map((entry) => entry.body.location.directory), [alpha, beta]);
  } finally {
    await harness.dispose();
  }
});
