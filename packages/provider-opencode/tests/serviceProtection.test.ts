import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { openCodeConfigurationScene, openCodeProjectReport } from './support/configurationScene.js';
import { credentialToolEchoes, readCredentialToolEchoes } from './support/credentialToolEcho.js';
import { createOpenCodeHarness } from './support/harness.js';
import { expectedOutputProtection } from './support/outputProtection.js';
import { masked, serviceFile, writeSceneFiles } from './support/processCredentialScene.js';

const incomplete = expectedOutputProtection();

for (const [label, files] of [
  ['a saved service', { 'home/.config/opencode/service.json': serviceFile({}) }],
  ['a registered service', { 'home/.local/state/opencode/service.json': '{"port":49374}' }],
  ['the default service can be started without a record', {}],
] as const) {
  test(`readiness reports incomplete protection for ${label}`, async () => {
    const scene = openCodeConfigurationScene({ written: {}, report: openCodeProjectReport({}),
      files, env: { OPENCODE_CONFIG_CONTENT: '{}' } });
    try {
      assert.ok(Array.isArray(scene.report));
      const harness = await createOpenCodeHarness({ version: '2.4.3', config: scene.report, events: [] }, { driverConfiguration: { env: scene.env } });
      try {
        const check = async () => {
          const result = await harness.checkReadiness();
          const report = (result.diagnostics.data as { outputProtection: Record<string, unknown> }).outputProtection;
          assert.deepEqual({ status: report.status, reasonCode: report.reasonCode }, incomplete);
        };
        await check();
        await harness.createSession(undefined, scene.project);
        await check();
      } finally {
        await harness.dispose();
      }
    } finally {
      scene.dispose();
    }
  });
}

test('an opening reports the untraced service in the session diagnostic', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ version: '2.4.3', events: [] }, { options: { onDiagnostic: (value) => diagnostics.push(value) } });
  try {
    await harness.createSession();
    const report = diagnostics.find(({ reasonCode }) => reasonCode === incomplete.reasonCode);
    assert.deepEqual(report?.outputProtection, incomplete);
  } finally {
    await harness.dispose();
  }
});

test('a new connection in the same project learns only from its own reports', async () => {
  const oldValue = 'test-value-0000-previous-account-unrelated';
  const newValue = 'test-value-0000-current-account-secret';
  const config = (configDir: string) => ({ providers: { 'claude-agent': { settings: { configDir } } } });
  const scene = openCodeConfigurationScene({ written: {}, env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  const firstPath = join(scene.root, 'previous', '.credentials.json');
  let firstOrigin: string | undefined;
  let secondConfigPending = false;
  writeSceneFiles(scene, { 'previous/.credentials.json': '{}', 'current/.credentials.json': JSON.stringify({ trustedDeviceToken: newValue }) });
  try {
    const harness = await createOpenCodeHarness({ version: '2.4.3', events: [credentialToolEchoes([[oldValue], [newValue]])],
      providers: { data: [{ id: 'claude-agent' }] } }, { driverConfiguration: { env: scene.env }, options: { async fetch(request, init) {
        const url = new URL(String(request));
        if (url.pathname !== '/api/config') return fetch(request, init);
        firstOrigin ??= url.origin;
        if (url.origin === firstOrigin) return Response.json(openCodeProjectReport(config('../previous'))(scene.root));
        secondConfigPending = true;
        await delay(150, undefined, { signal: init?.signal ?? undefined });
        return Response.json(openCodeProjectReport(config('../current'))(scene.root));
      } } });
    try {
      const first = await harness.createSession(undefined, scene.project);
      await first.close({ reason: 'shutdown' });
      writeFileSync(firstPath, JSON.stringify({ trustedDeviceToken: oldValue }));
      assert.deepEqual(await readCredentialToolEchoes(harness, scene.project), [oldValue, masked]);
      assert.equal(secondConfigPending, true);
    } finally {
      await harness.dispose();
    }
  } finally {
    scene.dispose();
  }
});

for (const [driverConfiguration, status, reason] of [
    [{ server: { kind: 'attach', url: 'http://127.0.0.1:1' }, binaryPath: undefined, credentials: undefined, env: undefined }, 'unavailable', 'opencode_api_unavailable'],
    [{ binaryPath: '/nonexistent-opencode-fixture/bin/opencode' }, 'missing_executable', 'opencode_binary_not_found'],
] as const) {
  test(`readiness reports the service limitation when ${status}`, async () => {
    const harness = await createOpenCodeHarness({ events: [] }, { driverConfiguration, options: { fetch: async () => new Response(null, { status: 503 }) } });
    try {
      const result = await harness.checkReadiness();
      assert.deepEqual([result.status, result.reason?.code, (result.diagnostics.data as { outputProtection?: unknown } | undefined)?.outputProtection],
        [status, reason, incomplete]);
    } finally {
      await harness.dispose();
    }
  });
}
