// ------------------------------------------------------------------------------------------------
//                description.test.ts - Codex description parity with the scripted harness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { CODEX_PROVIDER_DESCRIPTION } from '@agen-ai/provider-codex';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

import { createCodexTestInstance } from './support/codexHarness.js';

const description = CODEX_PROVIDER_DESCRIPTION;

test('the Codex description matches the default instance and its readiness advisory boundary', async (t) => {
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
    [description.recordedRelease, undefined], [newer, 'codex_version_newer_than_recorded'],
  ] as const) {
    const { instance, dispose } = await createCodexTestInstance({ probe: { userAgent: `codex_cli_rs/${version}` } });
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

test('the live-smoke fallback checks exactly the key variables Codex declares', () => {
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
