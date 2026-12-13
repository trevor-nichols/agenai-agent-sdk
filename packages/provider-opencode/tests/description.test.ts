// ------------------------------------------------------------------------------------------------
//                description.test.ts - OpenCode description parity with the scripted harness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { OPENCODE_PROVIDER_DESCRIPTION } from '@agen-ai/provider-opencode';

import { readOpenCodeSmokeSettings } from './live/support.js';
import { createOpenCodeHarness } from './support/harness.js';

const description = OPENCODE_PROVIDER_DESCRIPTION;

test('the OpenCode description matches the default instance and its readiness advisory boundary', async (t) => {
  const metadata = [description, description.harness, description.platforms, description.authentication,
    ...Object.values(description.authentication), ...description.authentication.harnessLogin, description.capabilities];
  assert.ok(metadata.every(Object.isFrozen));

  const savedKeys = Object.keys(process.env)
    .filter((name) => description.authentication.apiKey.includes(name.toUpperCase()))
    .map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of savedKeys) if (value !== undefined) process.env[name] = value;
  });
  for (const [name] of savedKeys) delete process.env[name];
  const [major, minor, patch] = description.recordedRelease.split('.');
  const newer = `${major}.${minor}.${Number(patch) + 1}`;
  for (const [version, advisoryCode] of [
    [description.recordedRelease, undefined], [newer, 'opencode_version_newer_than_recorded'],
  ] as const) {
    const { instance, dispose } = await createOpenCodeHarness({ events: [], version }, { driverConfiguration: { credentials: undefined } });
    t.after(dispose);
    assert.equal(instance.capabilities.providerKey, description.providerKey);
    assert.deepEqual(instance.capabilities, description.capabilities);
    const authentication = instance.capabilities.authentication;
    assert.equal(authentication.kind, 'supported');
    assert.deepEqual(authentication.flows, description.authentication.harnessLogin.map(({ flow }) => flow));

    const readiness = await instance.checkReadiness();
    const { compatibilityAdvisory } = readiness.diagnostics.data as { readonly compatibilityAdvisory?: { readonly code: string } };
    assert.deepEqual([readiness.status, readiness.version], ['ready', version]);
    if (advisoryCode === undefined) assert.equal(compatibilityAdvisory, undefined);
    else assert.equal(compatibilityAdvisory?.code, advisoryCode);
  }
});

test('the live-smoke fallback checks exactly the environment names OpenCode declares', () => {
  const names: string[] = [];
  const env = new Proxy({ AGEN_AI_LIVE_SMOKE: '1' }, {
    get(target, name) {
      if (typeof name === 'string' && !name.startsWith('AGEN_AI_')) names.push(name);
      return Reflect.get(target, name);
    },
  });
  const settings = readOpenCodeSmokeSettings({ env });
  assert.ok(settings.enabled);
  assert.equal(settings.credentials, 'harness-login');
  assert.deepEqual(names, description.authentication.apiKey.filter((entry) => /^[A-Z][A-Z0-9_]*$/u.test(entry)));
});
