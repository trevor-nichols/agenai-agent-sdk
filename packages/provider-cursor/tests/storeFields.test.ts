// ------------------------------------------------------------------------------------------------
//                storeFields.test.ts - Unclassified credential-store fields are protected at the floor
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { authDataDir, authStore, publishPastStore } from './support/mcpAuthStore.js';
import { payload } from './support/mcpFixtures.js';

test("a credential an MCP OAuth store holds outside its classified fields is protected at the 8-character floor", async (t) => {
  const secrets = ['test-value-0000-access', 'test-value-0000-unlisted-token', 'test-value-0000-nested-private-d', 'test-value-0000-code-verifier'];
  const ordinary = ['Bearer', 'read-write', 'fixture-client-id', 'http://127.0.0.1/callback', 'seven77'];
  await authStore(t, authDataDir(), 'unclassified-project', JSON.stringify({ server: {
    tokens: { access_token: secrets[0], token_type: ordinary[0], scope: ordinary[1], device_secret: secrets[1] },
    // jwks is any JSON in the SDK's schema, so a private key parameter nested there is unclassified.
    clientInfo: { client_id: ordinary[2], redirect_uris: [ordinary[3]], jwks: { keys: [{ kty: 'RSA', d: secrets[2] }] } },
    codeVerifier: secrets[3],
    note: ordinary[4],
  } }));
  const { text, warnings } = await publishPastStore([...secrets, ...ordinary].join(' '));
  assert.equal(text, payload([...secrets.map(() => '[REDACTED]'), ...ordinary].join(' ')));
  assert.deepEqual(warnings, []);
});

test("the scope names in a step-up record's signInMissing stay visible", async (t) => {
  // Cursor's recordTokens writes the requested scopes the server did not grant (977.js).
  const scopes = ['channels:history', 'https://www.googleapis.com/auth/gmail.modify'];
  await authStore(t, authDataDir(), 'step-up-project', JSON.stringify({ slack: {
    tokens: { access_token: 'test-value-0000-step-up-access', token_type: 'Bearer', scope: 'channels:read' },
    scopeStepUp: { grantedScopes: ['channels:read'], stepUpScopes: [], signInMissing: scopes },
  } }));
  const { text } = await publishPastStore(scopes.join(' '));
  assert.equal(text, payload(scopes.join(' ')));
});

test('an MCP OAuth store entry that is not an object is learned at the floor at every depth', async (t) => {
  const secrets = ['test-value-0000-top-level-string', 'test-value-0000-top-level-array'];
  await authStore(t, authDataDir(), 'top-level-project', JSON.stringify({ orphan: secrets[0], list: [{ access_token: secrets[1] }] }));
  const { text } = await publishPastStore(secrets.join(' '));
  assert.equal(text, payload(secrets.map(() => '[REDACTED]').join(' ')));
});

test("the login Cursor's SDK keeps in its own auth store is protected, and its other credentials at the floor", async (t) => {
  const store = join(process.env.HOME!, '.cursor', 'sdk', 'auth.json');
  await mkdir(dirname(store), { recursive: true });
  t.after(() => rm(dirname(store), { recursive: true, force: true }));
  // A login key keeps any length; a field the SDK's type does not list is unclassified.
  const secrets = ['k-1234', 'test-value-0000-unlisted-session'];
  const ordinary = ['https://api2.cursor.sh', 'person@example.invalid'];
  await writeFile(store, JSON.stringify({ version: 1, backendUrl: ordinary[0], apiKey: secrets[0], email: ordinary[1],
    createdAtMs: 1_700_000_000_000, sessionToken: secrets[1] }));
  const { text, warnings } = await publishPastStore([...secrets, ...ordinary].join(' '));
  assert.equal(text, payload([...secrets.map(() => '[REDACTED]'), ...ordinary].join(' ')));
  assert.deepEqual(warnings, []);
});
