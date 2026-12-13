// ------------------------------------------------------------------------------------------------
//                description.test.ts - Cursor's published description and materialized SDK capabilities
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { CURSOR_PROVIDER_DESCRIPTION, CURSOR_PROVIDER_KEY, createCursorCapabilities } from '@agen-ai/provider-cursor';
import { createCursorProviderDriver, type CursorSdkModule } from '@agen-ai/provider-cursor/node';
import { createScriptedCursorSdk, loadCursorFixture } from '@agen-ai/provider-cursor/testing';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';
import { definition, fakeKey } from './support.js';

const description = CURSOR_PROVIDER_DESCRIPTION;
const fixture = await loadCursorFixture('compatibility');

function isolateCursorKeyEnvironment(t: TestContext) {
  const keyNames = () => Object.keys(process.env).filter((name) => description.authentication.apiKey.includes(name.toUpperCase()));
  const inherited = keyNames().map((name) => [name, process.env[name]] as const);
  for (const [name] of inherited) delete process.env[name];
  t.after(() => {
    for (const name of keyNames()) delete process.env[name];
    for (const [name, value] of inherited) {
      if (value !== undefined) process.env[name] = value;
    }
  });
}

function sdkAt(version: string): CursorSdkModule {
  const sdk = createScriptedCursorSdk({ ...fixture, version });
  return {
    ...sdk,
    Cursor: { ...sdk.Cursor, auth: {
      async status() { return { status: 'logged-out' }; },
      async login() { throw new Error('This test does not start a login.'); },
      async logout() { throw new Error('This test does not sign out.'); },
    } },
  };
}

test('the frozen description matches a default instance at the recorded SDK release', async (t) => {
  isolateCursorKeyEnvironment(t);
  const driver = createCursorProviderDriver({ sdk: async () => sdkAt(description.recordedRelease) });
  const instance = await driver.materialize(definition);
  try {
    const { authentication, harness, platforms } = description;
    assert(authentication.external);
    for (const value of [description, harness, platforms, authentication, authentication.apiKey,
      authentication.harnessLogin, ...authentication.harnessLogin, authentication.external]) {
      assert(Object.isFrozen(value));
    }
    assert.deepEqual(instance.capabilities, description.capabilities);
    assert.deepEqual(instance.capabilities, createCursorCapabilities({ credentials: 'harness-login' }));
    assert.equal(description.providerKey, CURSOR_PROVIDER_KEY);
    assert.equal(driver.providerKey, description.providerKey);
    assert.equal(instance.capabilities.providerKey, description.providerKey);
    const capability = instance.capabilities.authentication;
    assert(capability.kind === 'supported');
    assert.deepEqual(capability.flows, authentication.harnessLogin.map(({ flow }) => flow));
    const readiness = await instance.checkReadiness();
    assert.equal(readiness.version, description.recordedRelease);
    assert.deepEqual(readiness.diagnostics.data, { authSource: 'stored_login' });
  } finally {
    await instance.dispose();
  }
});

test('the API-key capability factory matches an explicit-key instance', async () => {
  const instance = await createCursorProviderDriver({
    credentials: { apiKey: fakeKey },
    sdk: async () => sdkAt(description.recordedRelease),
  }).materialize(definition);
  try {
    assert.deepEqual(instance.capabilities.authentication, { kind: 'unsupported' });
    assert.deepEqual(instance.capabilities, createCursorCapabilities({ credentials: 'api-key' }));
  } finally {
    await instance.dispose();
  }
});

test('readiness advises when the SDK is one patch newer than the described release', async (t) => {
  isolateCursorKeyEnvironment(t);
  const [major, minor, patch] = description.recordedRelease.split('.');
  const version = `${major}.${minor}.${Number(patch) + 1}`;
  const instance = await createCursorProviderDriver({ sdk: async () => sdkAt(version) }).materialize(definition);
  try {
    const readiness = await instance.checkReadiness();
    assert.equal(readiness.version, version);
    assert.deepEqual(readiness.diagnostics.data, {
      authSource: 'stored_login',
      code: 'harness_version_newer_than_recorded',
      message: 'The harness is newer than the recorded release.',
    });
  } finally {
    await instance.dispose();
  }
});

test('live-smoke fallback checks exactly the described environment variables', () => {
  const reads: string[] = [];
  const env = new Proxy({ AGEN_AI_LIVE_SMOKE: '1' }, {
    get(target, name, receiver) {
      if (typeof name === 'string' && !name.startsWith('AGEN_AI_LIVE_SMOKE')) reads.push(name);
      return Reflect.get(target, name, receiver);
    },
  });
  const settings = readLiveSmokeSettings(description.providerKey, { env });
  assert(settings.enabled);
  assert.equal(settings.credentials, 'harness-login');
  assert.deepEqual(reads, description.authentication.apiKey);
});
