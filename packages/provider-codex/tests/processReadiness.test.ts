// ------------------------------------------------------------------------------------------------
//                processReadiness.test.ts - Codex readiness: version, settings, binary discovery and startup - Dependencies: recorded app-server
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { CodexEffectiveSettings } from '../src/node/effectiveSettings.js';
import type { CodexAppServerProcessReadinessOptions } from '../src/node/processProbe.js';
import { checkCodexAppServerProcessReadiness } from '../src/node/processReadiness.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexRecordedProcess } from './support/recordedAppServer.js';

const CODEX_TEST_ENV = { OPENAI_API_KEY: 'codex-test-token' };
const RECORDED_MODELS = CODEX_EFFECTIVE_CONFIGURATION.modelList.data.map(({ model }) => model);
const now = () => new Date('2026-07-05T19:00:00.000Z');

async function temporaryDirectory(t: TestContext, prefix = 'codex-readiness-'): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function readinessOptions(
  workingDirectory: string,
  codex: ScriptedCodexProcess,
  overrides: Partial<CodexAppServerProcessReadinessOptions> = {},
): CodexAppServerProcessReadinessOptions {
  return {
    authMode: 'api_key', binaryPath: '/usr/local/bin/codex', workingDirectory, processStartTimeoutMs: 1_000,
    env: CODEX_TEST_ENV, spawner: () => codex.process, now,
    ...overrides,
  };
}

const diagnosticsOf = (readiness: { diagnostics: { data: unknown } }) => readiness.diagnostics.data as Record<string, unknown>;

test('Codex process readiness reports the detected version and never refuses an unexpected one', async (t) => {
  const workingDirectory = await temporaryDirectory(t);
  const codex = codexRecordedProcess({ answers: { initialize: { result: { userAgent: 'codex_cli_rs/1.0.0 (test)' } } } });
  const ready = await checkCodexAppServerProcessReadiness(readinessOptions(workingDirectory, codex));
  const diagnostics = diagnosticsOf(ready);

  assert.equal(ready.status, 'ready');
  assert.equal(ready.version, '1.0.0');
  assert.deepEqual(diagnostics.authentication, { route: 'api_key' });
  assert.equal(diagnostics.reportedVersion, '1.0.0');
  assert.equal((diagnostics.compatibilityAdvisory as { code?: string } | undefined)?.code, 'codex_version_newer_than_recorded');
  assert.equal(diagnostics.modelCount, RECORDED_MODELS.length);
  assert.equal(JSON.stringify(ready).includes(CODEX_TEST_ENV.OPENAI_API_KEY), false);
  assert.equal(codex.killed(), true);

  for (const [userAgent, version, advisory] of [
    ['agen_ai_provider_codex/0.151.0 (Ubuntu 24.4.0; x86_64) unknown (agen_ai_provider_codex; 0.1.0)', '0.151.0', undefined],
    ['agen_ai_provider_codex (Ubuntu 24.4.0; x86_64)', undefined, 'codex_version_unreported'],
    ['codex_cli_rs/9.4.0 (Ubuntu 24.4.0; x86_64) unknown (agen_ai_provider_codex; 0.1.0)', '9.4.0', 'codex_version_newer_than_recorded'],
  ] as const) {
    const reported = await checkCodexAppServerProcessReadiness(readinessOptions(workingDirectory, codexRecordedProcess({
      answers: { initialize: { result: { userAgent, platformFamily: 'unix', platformOs: 'linux' } } },
    })));
    assert.equal(reported.status, 'ready', userAgent);
    assert.equal(reported.version, version, userAgent);
    assert.equal((diagnosticsOf(reported).compatibilityAdvisory as { code?: string } | undefined)?.code, advisory, userAgent);
  }
});

test("Codex process readiness reports the settings Codex resolves from the member's configuration", async (t) => {
  const workingDirectory = await temporaryDirectory(t);
  const codex = codexRecordedProcess({ configuration: 'neverReadOnly' });
  const reported: CodexEffectiveSettings[] = [];
  const ready = await checkCodexAppServerProcessReadiness(readinessOptions(workingDirectory, codex, {
    onEffectiveSettings: (settings) => { reported.push(settings); },
  }));

  assert.equal(ready.status, 'ready');
  assert.equal(reported.length, 1);
  assert.deepEqual(reported[0]!.configured, { approval_policy: 'never', sandbox_mode: 'read-only' });
  assert.deepEqual(reported[0]!.models.map(({ model }) => model), RECORDED_MODELS);
  assert.equal(reported[0]!.models.find(({ isDefault }) => isDefault)?.model, 'gpt-6.1-sol');
  const configRead = codex.sentMessages.find((message) => 'method' in message && message.method === 'config/read');
  assert.deepEqual(configRead && 'params' in configRead ? configRead.params : null, { includeLayers: false, cwd: workingDirectory });
});

test('Codex process readiness fails closed before spawn when live inputs are missing', async (t) => {
  const workingDirectory = await temporaryDirectory(t);
  let spawned = false;
  const spawner = () => {
    spawned = true;
    return createScriptedCodexProcess().process;
  };
  const check = (overrides: Partial<CodexAppServerProcessReadinessOptions>) => checkCodexAppServerProcessReadiness(
    readinessOptions(workingDirectory, createScriptedCodexProcess(), { processStartTimeoutMs: 20, spawner, ...overrides }),
  );

  for (const [readiness, status, reasonCode] of [
    [await check({ binaryPath: undefined }), 'missing_executable', 'codex_binary_missing'],
    [await check({ binaryPath: 'codex' }), 'unavailable', 'codex_binary_path_not_absolute'],
    [await check({ workingDirectory: '' }), 'unavailable', 'codex_working_directory_missing'],
    [await check({ workingDirectory: 'relative/project' }), 'unavailable', 'codex_working_directory_not_absolute'],
    [await check({ workingDirectory: join(workingDirectory, 'missing') }), 'unavailable', 'codex_working_directory_unreadable'],
  ] as const) {
    assert.deepEqual([readiness.status, readiness.reason?.code], [status, reasonCode]);
  }
  assert.equal(spawned, false);
});

test('Codex process readiness finds codex on the child PATH when no binary path is configured', async (t) => {
  const workingDirectory = await temporaryDirectory(t);
  const bin = await temporaryDirectory(t, 'codex-readiness-bin-');
  const installed = join(bin, 'codex');
  await writeFile(installed, '#!/bin/sh\n', { mode: 0o755 });
  let spawnedBinary: string | undefined;
  const codex = codexRecordedProcess();
  const readiness = await checkCodexAppServerProcessReadiness({
    authMode: 'api_key', workingDirectory, processStartTimeoutMs: 1_000, now,
    env: { ...CODEX_TEST_ENV, PATH: `/nonexistent:${bin}` },
    spawner: (binaryPath) => {
      spawnedBinary = binaryPath;
      return codex.process;
    },
  });

  assert.equal(readiness.status, 'ready', JSON.stringify(readiness));
  assert.equal(readiness.version, '0.167.2');
  assert.equal(spawnedBinary, installed);
});

test('Codex process readiness reports invalid stdout as a failed handshake', async (t) => {
  const workingDirectory = await temporaryDirectory(t);
  const codex = createScriptedCodexProcess([], (message, process) => {
    if ('method' in message && message.method === 'initialize') process.writeStdout('this is not json\n');
  });
  const readiness = await checkCodexAppServerProcessReadiness(readinessOptions(workingDirectory, codex));

  assert.equal(readiness.status, 'unavailable');
  assert.equal(readiness.reason?.code, 'codex_app_server_handshake_failed');
});

test('Codex process readiness reports startup failures with bounded redacted stderr', async (t) => {
  const workingDirectory = await temporaryDirectory(t);
  const silent = await checkCodexAppServerProcessReadiness(readinessOptions(workingDirectory, createScriptedCodexProcess(), {
    processStartTimeoutMs: 20,
  }));
  assert.equal(silent.status, 'unavailable');
  assert.equal(silent.reason?.code, 'codex_app_server_handshake_timeout');

  const stderr = `OPENAI_API_KEY=super-secret-token ${'x'.repeat(128)}`;
  const failed = createScriptedCodexProcess();
  const failedReadiness = await checkCodexAppServerProcessReadiness(readinessOptions(workingDirectory, failed, {
    spawner: () => {
      setImmediate(() => {
        failed.writeStderr(stderr);
        failed.exit(1);
      });
      return failed.process;
    },
  }));
  const diagnostics = diagnosticsOf(failedReadiness);

  assert.equal(failedReadiness.status, 'unavailable');
  assert.equal(failedReadiness.reason?.code, 'codex_app_server_startup_failed');
  assert.deepEqual([diagnostics.exitCode, diagnostics.stderrBytes], [1, Buffer.byteLength(stderr)]);
  assert.equal(Object.hasOwn(diagnostics, 'stderr'), false);
  assert.equal(JSON.stringify(failedReadiness).includes('super-secret-token'), false);
});
