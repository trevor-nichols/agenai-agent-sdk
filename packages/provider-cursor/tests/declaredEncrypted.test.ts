// ------------------------------------------------------------------------------------------------
//                declaredEncrypted.test.ts - Decrypted and JSON-escaped forms of protected values stay hidden
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import test from 'node:test';
import type { CursorProviderOptions, CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { authDataDir, authStore } from './support/mcpAuthStore.js';
import { compatibility } from './support/recordings.js';

const passphrase = 'fixture-passphrase-0000';
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
// `openssl pkey`, `openssl rsa -traditional` and `openssl ec` print these same PEM encodings.
const pem = (key: KeyObject, type: 'pkcs1' | 'pkcs8' | 'sec1', encrypted = false) =>
  String(key.export({ type, format: 'pem', ...(encrypted ? { cipher: 'aes-256-cbc', passphrase } : {}) }));
const keyLines = (block: string) => block.split('\n').filter((line) => line.length >= 40 && !line.startsWith('-----'));

async function relay(printed: string, options: Partial<CursorProviderOptions>) {
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [
    { source: 'delta', payload: { type: 'text-delta', text: 'Printed:\n' + printed + '\ndone' } },
  ] });
  const { registry, instance } = await open({ settingSources: [], sdk: async () => sdk, ...options });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const rows = events(await collect(session.startTurn(turn).outputs));
    assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
    return rows.flatMap((row) => row.type === 'content.delta' ? [row.payload.delta] : []).join('');
  } finally { await registry.dispose(); }
}

const published = (text: string, printed: string) => keyLines(printed).filter((line) => text.includes(line));

for (const credentialDiscovery of ['ambient', 'declared-only'] as const)
test(`a declared encrypted key and its declared passphrase keep every decrypted form hidden under ${credentialDiscovery}`, async () => {
  for (const [encrypted, printed] of [
    [pem(rsa, 'pkcs8', true), pem(rsa, 'pkcs8') + pem(rsa, 'pkcs1')],
    [pem(rsa, 'pkcs1', true), pem(rsa, 'pkcs1') + pem(rsa, 'pkcs8')],
    [pem(ec, 'pkcs8', true), pem(ec, 'sec1') + pem(ec, 'pkcs8')],
    [pem(ec, 'sec1', true), pem(ec, 'pkcs8')],
  ] as const) {
    const text = await relay(printed, { credentialDiscovery, extraSecretValues: [encrypted, passphrase] });
    assert.deepEqual(published(text, printed), [], encrypted.split('\n')[0]);
    assert(text.includes('[REDACTED]'));
  }
});

test("a passphrase learned from Cursor's credential store opens a declared encrypted key", async (t) => {
  await authStore(t, authDataDir(), 'passphrase-project', JSON.stringify({ server: { tokens: { access_token: passphrase, token_type: 'Bearer' } } }));
  const printed = pem(rsa, 'pkcs8');
  const text = await relay(printed, { extraSecretValues: [pem(rsa, 'pkcs8', true)] });
  assert.deepEqual(published(text, printed), []);
});

for (const holderFirst of [true, false]) test(`a login key recorded on the shared auth path ${holderFirst ? 'by another instance' : 'before this instance attached'} opens a declared encrypted key`, async (t) => {
  const loginKey = `fixture-login-key-0000-passphrase-${holderFirst}`;
  const key = String(rsa.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: loginKey }));
  const printed = pem(rsa, 'pkcs8');
  let signedIn = false;
  const sdk = (): CursorSdkModule => {
    const scripted = createScriptedCursorSdk({ ...compatibility, rows: [
      { source: 'delta', payload: { type: 'text-delta', text: 'Printed:\n' + printed + '\ndone' } },
    ] });
    // The scripted login writes no auth.json, so only the shared path carries the key.
    return { ...scripted, getDefaultSdkAuthPath: () => `/cursor-ms010-test-shared-unlock-${holderFirst}/auth.json`, Cursor: { ...scripted.Cursor, auth: {
      async login() { signedIn = true; return { apiKey: loginKey, apiKeyExpiresAtMs: Date.now() + 60_000 }; },
      async status() { return signedIn ? { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' } : { status: 'logged-out' }; },
      async logout() { signedIn = false; },
    } } };
  };
  const openHolder = async () => {
    const holder = await open({ credentials: 'harness-login', settingSources: [], sdk: async () => sdk(), extraSecretValues: [key] });
    t.after(() => holder.registry.dispose());
    return holder;
  };
  const early = holderFirst ? await openHolder() : undefined;
  const peer = await open({ credentials: 'harness-login', settingSources: [], sdk: async () => sdk() });
  t.after(() => peer.registry.dispose());
  const auth = peer.instance.adapter.authentication;
  assert(auth.kind === 'supported');
  await collect(auth.start({ attemptId: 'attempt:shared-unlock', flow: 'browser' }));
  const holder = early ?? await openHolder();
  const session = await holder.instance.adapter.createSession(sessionInput);
  const text = events(await collect(session.startTurn(turn).outputs))
    .flatMap((row) => row.type === 'content.delta' ? [row.payload.delta] : []).join('');
  assert.deepEqual(published(text, printed), []);
});

test('a protected value stays hidden in its JSON-escaped form, whatever its source', async (t) => {
  const key = pem(rsa, 'pkcs8');
  const inJson = JSON.stringify({ name: 'deploy', privateKey: key }, null, 2);
  assert.deepEqual(published(await relay(inJson, { extraSecretValues: [key] }), key), []);
  const quoted = 'fixture"secret-0000-with-quote';
  assert(!(await relay(JSON.stringify({ password: quoted }), { extraSecretValues: [quoted] })).includes('secret-0000-with-quote'));
  const stored = 'test-value-0000\\stored-token-with-backslash';
  await authStore(t, authDataDir(), 'escaped-project', JSON.stringify({ server: { tokens: { access_token: stored, token_type: 'Bearer' } } }));
  assert(!(await relay(JSON.stringify({ token: stored }), {})).includes('stored-token-with-backslash'));
});

test('a declared PEM block with an empty body leaves ordinary text and the turn intact', { timeout: 30_000 }, async () => {
  const text = await relay('ordinary words stay', { extraSecretValues: ['-----BEGIN PRIVATE KEY-----\n\n-----END PRIVATE KEY-----\n'] });
  assert(text.includes('ordinary words stay'));
});
