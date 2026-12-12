// ------------------------------------------------------------------------------------------------
//                readiness.test.ts - Timed-out probes relinquish their whole native process group
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';
import { createScriptedGrokBuildProcess } from '@agen-ai/provider-grok-build/testing';

const run = promisify(execFile);

test('Grok readiness uses the configured executable or the first executable on PATH', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'grok-version-discovery-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const directories = ['unexecutable', 'first', 'second'].map((name) => join(cwd, name));
  await Promise.all(directories.map(async (directory, index) => {
    await mkdir(directory);
    await writeFile(join(directory, 'grok'), [
      '#!/bin/sh',
      `if [ "$1" = --version ]; then echo "grok 1.0.${80 + index}"; else echo "You are logged in."; fi`,
      '',
    ].join('\n'), { mode: index === 0 ? 0o600 : 0o700 });
  }));
  for (const binaryPath of [undefined, join(directories[2]!, 'grok')]) {
    const driver = createGrokBuildProviderDriver({
      binaryPath, catalogWorkingDirectory: cwd, env: { HOME: cwd, PATH: directories.join(delimiter) },
      processFactory: createScriptedGrokBuildProcess().processFactory,
    });
    const instanceId = parseAgentInstanceId('grok-discovery');
    const registry = await createAgentProviderRegistry({
      drivers: [driver], definitions: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }],
    });
    try {
      const readiness = await registry.checkReadiness(instanceId);
      assert.equal(readiness.status, 'ready');
      assert.equal(readiness.version, binaryPath ? '1.0.82' : '1.0.81');
    } finally {
      await registry.dispose();
    }
  }
});

test('a timed-out Grok version probe joins its TERM-ignoring descendant before readiness settles', { timeout: 10_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'grok-version-cleanup-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const binaryPath = join(cwd, 'grok');
  await writeFile(binaryPath, [
    '#!/bin/sh',
    'case "$1" in',
    '  --version)',
    '    (trap "" TERM; exec sleep 60) &',
    '    echo "$!" > probe-child.pid',
    '    trap "exit 1" TERM',
    '    wait ;;',
    '  --help|models) exit 0 ;;',
    '  *) exit 2 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o700 });
  const driver = createGrokBuildProviderDriver({
    binaryPath, catalogWorkingDirectory: cwd, env: { HOME: cwd, PATH: '/usr/bin:/bin' },
    limits: { processStartTimeoutMs: 250 },
  });
  const instanceId = parseAgentInstanceId('grok-hung-version');
  const registry = await createAgentProviderRegistry({
    drivers: [driver], definitions: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }],
  });
  t.after(() => registry.dispose());
  const readiness = await registry.checkReadiness(instanceId);
  assert.equal(readiness.status, 'missing_executable');
  assert.equal(readiness.reason?.code, 'grok_build_binary_unusable');

  const pid = (await readFile(join(cwd, 'probe-child.pid'), 'utf8')).trim();
  assert.match(pid, /^\d+$/u);
  const status = await run('/bin/ps', ['-p', pid, '-o', 'stat=']).then(
    ({ stdout }) => stdout.trim(),
    (error: NodeJS.ErrnoException) => {
      assert.equal(error.code, 1);
      return '';
    },
  );
  assert.ok(status === '' || status.startsWith('Z'), 'the owned probe descendant was still executing');
});
