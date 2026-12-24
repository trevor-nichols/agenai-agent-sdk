// ------------------------------------------------------------------------------------------------
//                credentials.test.ts - OpenCode key isolation and retired OAuth export inputs
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { assertNoCredentialReads, createCredentialFixture } from '../../credentials/tests/fixture.js';
import { reserveSandboxOpenCode } from '../index.js';

const request = { guestExecutable: '/opt/agenai/native/opencode' as const, task: 'Perform the selected task.' };
const configuration = {
  ...request,
  selection: { provider: 'custom-plugin', model: 'custom-plugin/chosen', httpsDestinations: ['https://plugin.example.com'] },
  preparation: { bootstrapExecutable: '/opt/agenai/bin/agenai-credential-bootstrap', preparationTimeoutMs: 2000 },
};
const key = { kind: 'api_key', value: 'synthetic-plugin-key' } as const;

test('OpenCode rejects saved exports and malformed credentials on both routes before reading a path or reserving', async (t) => {
  const fixture = createCredentialFixture();
  t.after(() => fixture.owner.destroy());
  const sandbox = await fixture.owner.start();
  assertNoCredentialReads(t);
  let inspected = false;
  const legacy = {
    kind: 'auth_export', credentialId: 'cred_private', path: '/unopened/synthetic-private-export', lineage: 'caller_quiescent',
  };
  for (const credential of [
    undefined, null, { kind: 'api_key', value: ' ' }, legacy, { ...legacy, lineage: 'access_token_only' },
    { ...legacy, get path() { inspected = true; throw new Error(legacy.path); } },
    { ...key, path: legacy.path }, { ...key, credentialId: legacy.credentialId }, { ...key, lineage: 'access_token_only' },
    { type: 'oauth', methodID: 'chatgpt-headless', access: 'synthetic-access', refresh: 'synthetic-refresh', expires: 0 },
    new Proxy({}, { ownKeys() { throw new Error(key.value); } }),
  ]) {
    const rejection = { name: 'TypeError', message: 'Pass an explicit api_key credential. Saved logins are unsupported here.' };
    assert.throws(() => Reflect.apply(reserveSandboxOpenCode, undefined, [sandbox, { ...request, credential }]), rejection);
    await assert.rejects(Reflect.apply(reserveSandboxOpenCode, undefined, [sandbox, { ...configuration, credential }]), rejection);
  }
  assert.equal(inspected, false);
  assert.equal(fixture.processCalls, 0);
  await sandbox.stop();
});

test('OpenCode preserves a selected plugin and supplies its key only through the private native import', async (t) => {
  const fixture = createCredentialFixture({ bootstrap: true });
  t.after(() => fixture.owner.destroy());
  const { preflight, reservation } = await reserveSandboxOpenCode(await fixture.owner.start(), { ...configuration, credential: key });
  assert.equal(preflight.nativeProvider, configuration.selection.provider);
  assert.equal(preflight.refresh, 'not_applicable');
  await reservation.start();
  const spec = fixture.specification;
  assert(spec);
  assert.deepEqual(JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT!), { model: configuration.selection.model, default_agent: 'build' });
  assert(!JSON.stringify({ spec, preflight }).includes(key.value));
  assert(fixture.credentialFile);
  const entries = JSON.parse(fixture.credentialFile.bytes.toString());
  assert.equal(entries.length, 1);
  assert.equal(entries[0].integrationID, configuration.selection.provider);
  assert.deepEqual(entries[0].value, { type: 'key', key: key.value });
  await reservation.stop();
  assert.deepEqual([...fixture.resources], ['storage']);
});

test('OpenCode cancellation before import neither reserves a process nor reports the caller reason', async (t) => {
  const fixture = createCredentialFixture({ bootstrap: true });
  t.after(() => fixture.owner.destroy());
  const sandbox = await fixture.owner.start();
  const signal = AbortSignal.abort(new Error(key.value));
  await assert.rejects(reserveSandboxOpenCode(sandbox, { ...configuration, credential: key, signal }),
    { name: 'AbortError', message: 'Sandbox reservation cancelled.' });
  assert.equal(fixture.processCalls, 0);
  assert.equal(fixture.credentialFile, undefined);
  await sandbox.stop();
});
