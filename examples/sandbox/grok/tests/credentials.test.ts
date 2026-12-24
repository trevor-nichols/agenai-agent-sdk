import assert from 'node:assert/strict';
import test from 'node:test';
import { assertNoCredentialReads, createCredentialFixture } from '../../credentials/tests/fixture.js';
import { reserveSandboxGrok } from '../launch.js';

const guestExecutable = '/opt/agenai/native/grok';
const key = { kind: 'api_key', value: 'synthetic-selected-xai-key' } as const;

test('Grok rejects both saved-login variants, expired tokens and ambiguous inputs before touching the path or reserving', async (t) => {
  const fixture = createCredentialFixture();
  t.after(() => fixture.owner.destroy());
  const sandbox = await fixture.owner.start();
  assertNoCredentialReads(t);
  let inspected = false;
  const legacy = (lineage: string) => ({
    kind: 'auth_json', lineage, bootstrapExecutable: '/opt/agenai/bin/agenai-credential-bootstrap', preparationTimeoutMs: 1000,
    path: '/unopened/synthetic-private-path',
  });
  for (const credential of [undefined, { ...key, value: '' }, { ...key, value: '   ' }, legacy('access_token_only'), legacy('caller_quiescent'),
    { ...legacy('access_token_only'), get path() { inspected = true; throw new Error('synthetic-private-path'); } },
    { ...key, path: '/unopened/synthetic-private-path' }, { kind: 'auth_token', value: 'synthetic-bearer', expires_at: '2000-01-01' }]) {
    assert.throws(() => Reflect.apply(reserveSandboxGrok, undefined, [sandbox, { guestExecutable, credential }]),
      (error: unknown) => error instanceof TypeError && /api_key/u.test(error.message) && !/synthetic/u.test(error.message));
  }
  assert.equal(inspected, false);
  assert.equal(fixture.processCalls, 0);
  await sandbox.stop();
});

test('Grok respects pre-launch cancellation and supplies only the selected key to the native API', async (t) => {
  const fixture = createCredentialFixture();
  t.after(() => fixture.owner.destroy());
  const sandbox = await fixture.owner.start();
  assert.throws(() => reserveSandboxGrok(sandbox, { guestExecutable, credential: key, signal: AbortSignal.abort(new Error(key.value)) }),
    (error: unknown) => error instanceof DOMException && error.name === 'AbortError' && !String(error).includes(key.value));
  assert.equal(fixture.processCalls, 0);
  const { reservation, preflight } = reserveSandboxGrok(sandbox, { guestExecutable, credential: key });
  const streams = await reservation.start();
  const env = fixture.specification?.env;
  assert.ok(env);
  assert.equal(env.XAI_API_KEY, key.value);
  assert.equal(env.GROK_XAI_API_BASE_URL, 'https://api.x.ai/v1');
  assert.deepEqual(Object.keys(env).filter(name => /auth|token|bearer/iu.test(name)), []);
  assert.equal(preflight.credentialRoute, 'api_key');
  assert.equal(preflight.refresh, 'not_applicable');
  assert(!JSON.stringify(preflight).includes(key.value));
  assert.equal(fixture.processCalls, 1);
  assert.equal(fixture.credentialFile, undefined);
  await new Promise<void>((resolve, reject) => streams.stdin.write(Buffer.from('original ACP input\n'), error => error ? reject(error) : resolve()));
  assert.equal(Buffer.concat(fixture.nativeInput).toString(), 'original ACP input\n');
  await reservation.stop();
  assert.deepEqual([...fixture.resources], ['storage']);
});
