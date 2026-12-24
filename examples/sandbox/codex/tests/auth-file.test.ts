// ------------------------------------------------------------------------------------------------
//                auth-file.test.ts - Reject retired host login routes before filesystem access
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertNoCredentialReads, createCredentialFixture } from '../../credentials/tests/fixture.js';
import { reserveSandboxCodex } from '../index.js';

const guestExecutable = '/opt/agenai/native/codex';

test('Codex refuses both saved login variants without inspecting even a stale source', async (t) => {
  const physical = createCredentialFixture();
  t.after(() => physical.owner.destroy());
  const sandbox = await physical.owner.start();
  const directory = await fs.mkdtemp(join(tmpdir(), 'codex-retired-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'selected.json');
  const secret = 'synthetic-expired-account';
  const original = JSON.stringify({ auth_mode: 'chatgpt', last_refresh: '2000-01-01T00:00:00Z',
    tokens: { access_token: secret, id_token: secret, refresh_token: secret, account_id: secret } });
  await fs.writeFile(path, original, { mode: 0o600 });

  const checkReads = assertNoCredentialReads(t);
  let getterCalls = 0;
  try {
    for (const lineage of ['caller_quiescent', 'access_token_only']) {
      const legacy = { kind: 'auth_json', path, lineage, bootstrapExecutable: '/opt/agenai/bin/agenai-credential-bootstrap',
        preparationTimeoutMs: 1000 };
      for (const credential of [legacy, { ...legacy, path: join(directory, 'missing') },
        { ...legacy, value: secret }, { ...legacy, get path(): string { getterCalls++; throw new Error(secret); } }]) {
        await assert.rejects(Reflect.apply(reserveSandboxCodex, undefined, [sandbox, { guestExecutable, credential }]), (error: unknown) => {
          assert(error instanceof TypeError);
          assert.equal(error.message, 'Supply only an explicit Codex api_key. For ChatGPT device sign-in, use the separate native-auth example.');
          assert.equal(error.cause, undefined);
          return true;
        });
      }
    }
    assert.equal(getterCalls, 0);
  } finally {
    checkReads();
  }
  assert.equal(await fs.readFile(path, 'utf8'), original);
  assert.equal(physical.processCalls, 0);
  assert.deepEqual([...physical.resources], ['compute', 'storage']);
});

test('cancellation before a Codex API-key call hides the reason and reserves nothing', async (t) => {
  const physical = createCredentialFixture();
  t.after(() => physical.owner.destroy());
  const sandbox = await physical.owner.start();
  const signal = AbortSignal.abort(new Error('synthetic-sensitive-reason'));
  await assert.rejects(reserveSandboxCodex(sandbox, { guestExecutable, signal,
    credential: { kind: 'api_key', value: 'synthetic-selected-key' } }), {
    name: 'AbortError', message: 'Sandbox reservation cancelled.',
  });
  assert.equal(physical.processCalls, 0);
  assert.deepEqual([...physical.resources], ['compute', 'storage']);
});
