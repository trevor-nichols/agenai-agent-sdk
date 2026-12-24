// ------------------------------------------------------------------------------------------------
//                credentials.test.ts - Retired Claude account inputs cannot enter the Agent SDK
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSandboxClaudeRun } from '../index.js';
import { fixture, request, sdkFixture } from './fixture.js';

test('Claude refuses saved logins, expired credentials and bearer tokens without reading the source', async (t) => {
  const physical = fixture();
  t.after(() => physical.owner.destroy());
  const sandbox = await physical.owner.start();
  const sdk = sdkFixture();
  const directory = await fs.mkdtemp(join(tmpdir(), 'claude-retired-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'selected.json');
  const secret = 'synthetic-expired-account';
  const original = JSON.stringify({ claudeAiOauth: { accessToken: secret, refreshToken: secret, expiresAt: 1 } });
  await fs.writeFile(path, original, { mode: 0o600 });

  const legacy = { kind: 'auth_json', path, lineage: 'caller_quiescent',
    bootstrapExecutable: '/opt/agenai/bin/agenai-credential-bootstrap', preparationTimeoutMs: 1000 };
  let getterCalls = 0;
  const credentials = [
    undefined, legacy, { ...legacy, path: join(directory, 'missing') }, { ...legacy, value: secret },
    { ...legacy, get path(): string { getterCalls++; throw new Error(secret); } },
    { ...request.credential, path }, { kind: 'oauth_token', value: secret },
    { kind: 'oauth_token', get value(): string { getterCalls++; throw new Error(secret); } },
    new Proxy({}, { ownKeys() { throw new Error(secret); } }),
  ];
  const calls = [t.mock.method(fs, 'lstat'), t.mock.method(fs, 'open'), t.mock.method(fs, 'readFile')];
  syncBuiltinESMExports();
  try {
    for (const credential of credentials) {
      assert.throws(() => Reflect.apply(createSandboxClaudeRun, undefined, [sdk.sdk, sandbox, { ...request, credential }]), (error: unknown) => {
        assert(error instanceof TypeError);
        assert.equal(error.message, 'Invalid Claude sandbox request. Supply only an explicit Anthropic api_key or use local Claude Code sign-in outside this example.');
        assert.equal(error.cause, undefined);
        return true;
      });
    }
    assert.equal(getterCalls, 0);
    for (const call of calls) assert.equal(call.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(await fs.readFile(path, 'utf8'), original);
  assert.equal(sdk.calls, 0);
  assert.equal(physical.processCalls, 0);
  assert.deepEqual([...physical.resources], ['compute', 'storage']);
});

test('pre-cancelled Claude API-key requests never enter the SDK or reserve a process', async (t) => {
  const physical = fixture();
  t.after(() => physical.owner.destroy());
  const sandbox = await physical.owner.start();
  const sdk = sdkFixture();
  const signal = AbortSignal.abort(new Error('synthetic-sensitive-reason'));
  assert.throws(() => createSandboxClaudeRun(sdk.sdk, sandbox, { ...request, signal }), {
    name: 'AbortError', message: 'Sandbox reservation cancelled.',
  });
  assert.equal(sdk.calls, 0);
  assert.equal(physical.processCalls, 0);
});
