// ------------------------------------------------------------------------------------------------
//                settingsProbe.test.ts - The configuration catalog probes Codex lightly and rarely - Dependencies: recorded app-server
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { createCodexEffectiveSettingsSource, type CodexEffectiveSettings } from '../src/node/effectiveSettings.js';
import { readCodexAppServerSettings } from '../src/node/processProbe.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { codexFixtureHostPath, codexHostReads, withCodexHostInputs } from './support/hostInputs.js';
import { codexRecordedProcess } from './support/recordedAppServer.js';

const settings = (model: string): CodexEffectiveSettings => ({ models: [], configured: { model }, configuredLabels: { model } });

test('the catalog probe runs every 30 seconds after a change and backs off to 5 minutes while unchanged', async () => {
  let clock = 0;
  const reported = [settings('a'), settings('a'), settings('a'), settings('b')];
  let probes = 0;
  const source = createCodexEffectiveSettingsSource({
    now: () => clock,
    probe: async () => reported[Math.min(probes++, reported.length - 1)]!,
  });
  const signal = new AbortController().signal;
  const readAt = async (milliseconds: number) => {
    clock = milliseconds;
    return (await source.read(signal)).configured.model;
  };
  assert.equal(await readAt(0), 'a');
  assert.equal(await readAt(29_999), 'a');
  assert.equal(probes, 1);
  await readAt(30_000);
  assert.equal(probes, 2);
  await readAt(89_999);
  assert.equal(probes, 2);
  await readAt(90_000);
  assert.equal(probes, 3);
  assert.equal(await readAt(210_000), 'b');
  assert.equal(probes, 4);
  source.observe(settings('b'));
  await readAt(269_999);
  assert.equal(probes, 4);

  const aborted = new AbortController();
  aborted.abort(new Error('catalog refresh stopped'));
  await assert.rejects(source.read(aborted.signal), /catalog refresh stopped/u);
  assert.equal(probes, 4);
});

test('the settings probe reads model/list, config/read and permissionProfile/list without the account probe and honors its abort signal', async (t) => {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-settings-probe-')));
  t.after(() => rm(workingDirectory, { recursive: true, force: true }));
  await mkdir(join(workingDirectory, '.git'));
  await writeFile(join(workingDirectory, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const requirements = codexFixtureHostPath('/etc/codex/requirements.toml')!;
  await mkdir(dirname(requirements), { recursive: true });
  await writeFile(requirements, '[config_server.oauth]\ntoken_url = "https://fixture.invalid/token"\n');
  t.after(() => rm(requirements, { force: true }));
  const diagnostics: string[] = [];
  const options = {
    authMode: 'api_key' as const, binaryPath: '/usr/local/bin/codex', workingDirectory,
    processStartTimeoutMs: 60_000, env: { OPENAI_API_KEY: 'fixture-openai-key', PATH: '/usr/bin', HOME: workingDirectory },
    onFailure: (failure: { reasonCode: string }) => { diagnostics.push(failure.reasonCode); },
  };
  const probe = codexRecordedProcess({ configuration: 'neverReadOnly' });
  const read = await withCodexHostInputs(() => readCodexAppServerSettings({
    ...options, signal: new AbortController().signal, spawner: () => probe.process,
  }));
  assert.deepEqual(codexHostReads().requested.filter((path) => path.endsWith('/requirements.toml')), ['/etc/codex/requirements.toml']);
  assert.deepEqual(codexHostReads().reached, []);
  assert.ok(diagnostics.includes('codex_configuration_credentials_untraced'));
  assert.deepEqual(read.configured, { approval_policy: 'never', sandbox_mode: 'read-only' });
  assert.equal(read.models.length, CODEX_EFFECTIVE_CONFIGURATION.modelList.data.length);
  assert.deepEqual(probe.sentMessages.flatMap((message) => 'method' in message && message.method.includes('/') ? [message.method] : []),
    ['account/login/start', 'config/read', 'configRequirements/read', 'model/list', 'permissionProfile/list']);

  const stopped = new AbortController();
  const started = Date.now();
  const hanging = readCodexAppServerSettings({
    ...options, signal: stopped.signal,
    spawner: () => codexRecordedProcess({ silent: new Set(['model/list']) }).process,
  });
  setTimeout(() => stopped.abort(new Error('catalog refresh stopped')), 50);
  await assert.rejects(hanging);
  assert.ok(Date.now() - started < 5_000);
});
