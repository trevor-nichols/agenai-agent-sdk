// ------------------------------------------------------------------------------------------------
//                credentials.test.ts - Cursor CLI key isolation and retired account inputs
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { assertNoCredentialReads, createCredentialFixture } from '../../credentials/tests/fixture.js';
import { reserveSandboxCursor } from '../index.js';

const request = {
  guestExecutable: '/opt/agenai/native/cursor-agent' as const, model: 'selected-account-model', task: 'Perform the selected task.',
};
const key = { kind: 'api_key', value: 'synthetic-cursor-user-key' } as const;

test('Cursor uses the explicit user key with a fresh in-memory store and no token or file', async (t) => {
  const fixture = createCredentialFixture();
  t.after(() => fixture.owner.destroy());
  const { reservation, preflight } = reserveSandboxCursor(await fixture.owner.start(), { ...request, credential: key });
  const spec = fixture.specification;
  assert(spec);
  assert.equal(spec.env.CURSOR_API_KEY, key.value);
  assert.equal(spec.env.CURSOR_AUTH_TOKEN, undefined);
  assert.equal(spec.env.AGENT_CLI_CREDENTIAL_STORE, 'memory');
  assert.equal(spec.env.XDG_CONFIG_HOME, '/home/sandbox/config');
  assert.equal(spec.executable, request.guestExecutable);
  assert.equal(preflight.credentialRoute, 'api_key');
  assert.equal(fixture.processCalls, 1);
  assert(!JSON.stringify({ preflight, args: spec.args }).includes(key.value));
  await reservation.start();
  assert.equal(fixture.credentialFile, undefined);
  await reservation.stop();
  assert.deepEqual([...fixture.resources], ['storage']);
});

test('Cursor refuses saved accounts, tokens and ambiguous keys without inspecting a path or reserving', async (t) => {
  const fixture = createCredentialFixture();
  t.after(() => fixture.owner.destroy());
  const sandbox = await fixture.owner.start();
  assertNoCredentialReads(t);
  let inspected = false;
  const legacy = {
    kind: 'auth_json', lineage: 'caller_quiescent', bootstrapExecutable: '/opt/agenai/bin/agenai-credential-bootstrap',
    preparationTimeoutMs: 1000, path: '/unopened/synthetic-private-path',
  };
  const pair = { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh' };
  for (const credential of [
    undefined, null, { kind: 'api_key', value: ' ' }, legacy,
    { ...legacy, get path() { inspected = true; throw new Error(legacy.path); } },
    { ...key, path: legacy.path }, { ...key, ...pair }, pair, { ...pair, expires: 0 },
    { kind: 'auth_token', value: pair.accessToken },
    new Proxy({}, { ownKeys() { throw new Error(pair.refreshToken); } }),
  ]) {
    assert.throws(() => Reflect.apply(reserveSandboxCursor, undefined, [sandbox, { ...request, credential }]),
      { name: 'TypeError', message: 'Supply an explicit Cursor user API key. Saved logins cannot be imported.' });
  }
  assert.equal(inspected, false);
  assert.equal(fixture.processCalls, 0);
  await sandbox.stop();
});

test('Cursor cancellation before key delivery neither reserves a process nor reports the caller reason', async (t) => {
  const fixture = createCredentialFixture();
  t.after(() => fixture.owner.destroy());
  const sandbox = await fixture.owner.start();
  const signal = AbortSignal.abort(new Error(key.value));
  assert.throws(() => reserveSandboxCursor(sandbox, { ...request, credential: key, signal }),
    { name: 'AbortError', message: 'Sandbox reservation cancelled.' });
  assert.equal(fixture.processCalls, 0);
  await sandbox.stop();
});
