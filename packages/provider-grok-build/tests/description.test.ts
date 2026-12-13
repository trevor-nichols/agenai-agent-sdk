// ------------------------------------------------------------------------------------------------
//                description.test.ts - Grok Build description parity with the scripted harness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { GROK_BUILD_PROVIDER_DESCRIPTION } from '@agen-ai/provider-grok-build';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

import { createGrokBuildAdapterHarness } from './support/grokBuildAdapterTestHarness.js';

const description = GROK_BUILD_PROVIDER_DESCRIPTION;

test('the Grok Build description matches the default instance and its readiness advisory boundary', async (t) => {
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
  assert.equal(description.recordedRelease, '1.0.89');
  for (const [version, advisoryCode] of [
    ['1.0.89', undefined], ['1.0.90', 'grok_build_version_newer_than_recorded'],
  ] as const) {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { version });
    t.after(harness.cleanup);
    const instance = await harness.instance;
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

test('the live-smoke fallback checks exactly the key variables Grok Build declares', () => {
  const names: string[] = [];
  const env = new Proxy({ AGEN_AI_LIVE_SMOKE: '1' }, {
    get(target, name) {
      if (typeof name === 'string' && !name.startsWith('AGEN_AI_')) names.push(name);
      return Reflect.get(target, name);
    },
  });
  const settings = readLiveSmokeSettings(description.providerKey, { env });
  assert.ok(settings.enabled);
  assert.equal(settings.credentials, 'harness-login');
  assert.deepEqual(names, description.authentication.apiKey);
});
