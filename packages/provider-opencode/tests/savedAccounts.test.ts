// ------------------------------------------------------------------------------------------------
//                savedAccounts.test.ts - OpenCode's saved accounts, learned from its own report of them and never kept (A4, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { openCodeConfigurationScene, openCodeGuardAfter } from './support/configurationScene.js';
import { credentialToolEcho, readCredentialToolEcho } from './support/credentialToolEcho.js';
import { createOpenCodeHarness, ofType, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, runOpenCodeTurn, type OpenCodeHarness } from './support/harness.js';
import { savedMcpAccount } from './support/oauthSpellings.js';

const KEY = 'sk-saved-account-key-0001';
const SHORT = 'q7z';
const ACCESS = 'oauth-access-saved-0001';
const REFRESH = 'oauth-refresh-saved-0001';
const ID_TOKEN = 'id-token-saved-0001';
const ORDINARY = ['Work account', 'github.example.com', 'my-models', 'device', 'cred_saved_oauth'];
const SAVED = [
  { id: 'cred_saved_key', integrationID: 'openai', label: 'Work account', active: true, value: { type: 'key', key: KEY } },
  { id: 'cred_saved_short', integrationID: 'deepseek', label: 'Short', active: false, value: { type: 'key', key: SHORT } },
  { id: 'cred_saved_oauth', integrationID: 'github-copilot', label: 'Copilot', active: true, value: { type: 'oauth', methodID: 'device',
    access: ACCESS, refresh: REFRESH, expires: 1, metadata: { idToken: ID_TOKEN, enterpriseUrl: 'github.example.com' } } },
  { id: 'cred_saved_external', integrationID: 'azure', label: 'Entra', active: true, value: { type: 'external', methodID: 'azure-cli',
    metadata: { resourceName: 'my-models' } } },
];
const account = (id: string, key: string) => ({ id, integrationID: 'anthropic', label: 'Later', active: true, value: { type: 'key', key } });

const savedAccountReads = (harness: OpenCodeHarness) => harness.requests().filter((entry) => entry.kind === 'request' && entry.method === 'GET'
  && entry.path === '/api/credential').length;

/** OpenCode echoing `text` in a toast, which the provider publishes as a warning. */
const toast = (text: string): OpenCodeRecordedEvent => ({ event: { type: 'tui.toast.show', data: { variant: 'warning', title: 'Echo', message: text } } });
const echoed = (events: Awaited<ReturnType<typeof runOpenCodeTurn>>) => ofType(events, 'runtime.warning')
  .filter((event) => event.payload.code === 'opencode_toast_warning').map((event) => event.payload.message);
const protection = async (harness: OpenCodeHarness) => ((await harness.checkReadiness()).diagnostics.data as { outputProtection: unknown }).outputProtection;

test('a fresh tool echo of OpenCode auth export masks only the credential leaf of the MCP client', async () => {
  const clientSecret = 'test-value-0000-dcr-secret';
  const mcp = savedMcpAccount('Search', {
    serverUrl: 'https://mcp.example.test/search', tokenType: 'Bearer',
    client: { client_id: 'fixture-client', client_secret: clientSecret, redirect_uris: ['http://127.0.0.1/cb'],
      token_endpoint_auth_method: 'none', software_statement: 'fixture software metadata' },
    discovery: { secret: 'test-value-0000-discovery-control' },
  });
  const other = { ...SAVED[2]!, value: { ...SAVED[2]!.value,
    metadata: { serverUrl: 'https://provider.example.test', client: { client_secret: 'test-value-0000-other-client-control' } } } };
  const exported = [mcp, other];
  const text = JSON.stringify(exported) + '\nThe registration method is none.';
  const harness = await createOpenCodeHarness({ savedCredentials: exported, events: [credentialToolEcho([text])] });
  try {
    const output = await readCredentialToolEcho(harness);
    const expected = [clientSecret, mcp.value.access, mcp.value.refresh, ACCESS, REFRESH]
      .reduce((json, secret) => json.replaceAll(secret, '[REDACTED]'), text);
    assert.equal(output, expected);
    assert.ok(!output.includes(clientSecret));
  } finally {
    await harness.dispose();
  }
});

test('every saved account OpenCode reports (GET /api/credential) has its key material learned at any length: a key, a short key, '
  + 'OAuth\'s access and refresh tokens and a credential field of its metadata; its labels, ids, methods and other metadata stay ordinary, '
  + 'and the serialized readiness holds none of them', async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([KEY, SHORT, ACCESS, REFRESH, ID_TOKEN, ...ORDINARY].map(toast))],
    savedCredentials: SAVED });
  try {
    const session = await harness.createSession();
    const opened = harness.requests().some((entry) => entry.method === 'GET' && entry.path === '/api/credential');
    const events = await runOpenCodeTurn(session, openCodeTurn('Show me'));
    assert.deepEqual(echoed(events), [...Array.from({ length: 5 }, () => 'Echo: [REDACTED]'), ...ORDINARY.map((text) => `Echo: ${text}`)]);
    assert.ok(opened, 'the opening reads them, before any turn');
    const readiness = JSON.stringify([await harness.checkReadiness(), await harness.instance.authenticationState!.read()]);
    for (const secret of [KEY, ACCESS, REFRESH, ID_TOKEN]) assert.ok(!readiness.includes(secret), secret);
    assert.ok(!readiness.includes(`"${SHORT}"`) && !readiness.includes('[REDACTED]'), 'readiness copies no saved account\'s value, so it redacts none');
  } finally {
    await harness.dispose();
  }
});

test('a saved-account metadata scheme stays visible at a cut before its token', async () => {
  const scheme = 'AWS4-HMAC-SHA256';
  const token = 'test-value-0000';
  const short = 'q9a';
  const ordinary = 'test-region-0000';
  const saved = SAVED[2]!;
  const savedCredentials = [{ ...saved, value: { ...saved.value,
    metadata: { fixtureToken: `${scheme} ${token}`, shortToken: short, region: ordinary } } }];
  const body = [`Show ${scheme}`, `Show ${scheme} ${token}`, token, short, ordinary].flatMap((text, index): OpenCodeRecordedEvent[] => {
    const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: `msg_saved_scheme_${index}`, ordinal: 0 };
    return [
      { event: { type: 'session.text.started', data } },
      { event: { type: 'session.text.delta', data: { ...data, delta: text } } },
      { event: { type: 'session.text.ended', data: { ...data, text } } },
    ];
  });
  const events = openCodeSyntheticTurn(body);
  const harness = await createOpenCodeHarness({ savedCredentials, events: [events] });
  try {
    const output = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Show the example.'));
    assert.deepEqual(ofType(output, 'turn.completed').map(({ payload }) => payload.outcome), ['completed']);
    const text = new Map<string, string>();
    for (const { payload } of ofType(output, 'content.delta')) {
      text.set(payload.itemId, (text.get(payload.itemId) ?? '') + payload.delta);
    }
    assert.deepEqual([...text.values()], [`Show ${scheme}`, 'Show [REDACTED]', '[REDACTED]', '[REDACTED]', ordinary]);
  } finally {
    await harness.dispose();
  }
});

type Schema = Readonly<{ type?: string; $ref?: string; properties?: Readonly<Record<string, Schema>>; anyOf?: readonly Schema[] }>;

test('the key material learned is what OpenCode 2.2.5\'s own credential schema holds (its recorded /openapi.json): every string field of '
  + 'a key, OAuth and external credential but its type tag and method id, and a credential field of its free-form metadata', async () => {
  // Keep the public echo regressions runnable on snapshots with an older reader.
  const { createOpenCodeCredentialSet } = await import('../src/node/credentialSet.js');
  const { openCodeSavedAccountObservations } = await import('../src/node/savedAccounts.js');
  const schemas = (JSON.parse(readFileSync(new URL('../fixtures/v2.2.5/openapi.json', import.meta.url), 'utf8')) as { components: { schemas: Record<string, Schema> } })
    .components.schemas;
  const named = (schema: Schema) => (schema.$ref ? schemas[schema.$ref.split('/').pop()!]! : schema);
  const variants = schemas['Credential.Value']!.anyOf!.map((variant) => [variant.$ref!.split('/').pop()!, named(variant)] as const);
  assert.deepEqual(variants.map(([name]) => name).sort(), ['Credential.External', 'Credential.Key', 'Credential.OAuth']);
  for (const [name, schema] of variants) {
    const fields = Object.entries(schema.properties!);
    const value = Object.fromEntries(fields.map(([field, property]) => [field, field === 'metadata' ? { apiKey: `${name}-metadata-key`, region: 'us-east-1' }
      : named(property).type === 'string' ? `${name}-${field}` : 1]));
    const secrets = fields.filter(([field, property]) => !['type', 'methodID'].includes(field) && named(property).type === 'string').map(([field]) => `${name}-${field}`);
    const set = createOpenCodeCredentialSet();
    try {
      for (const observation of openCodeSavedAccountObservations({ data: [{ id: 'cred_schema', integrationID: 'openai', label: 'Schema', active: true, value }] })) {
        set.observe(observation);
      }
      assert.deepEqual([...set.values].sort(), [...secrets, `${name}-metadata-key`].sort(), name);
    } finally {
      set.dispose();
    }
  }
});

test('an account saved later is learned: one another client saved between turns by the next turn\'s read, before its output, and one '
  + 'saved during a turn once OpenCode says its credentials, integrations or providers changed', async () => {
  const between = await createOpenCodeHarness({ events: [[...openCodeSyntheticTurn([], 'msg_saved_a'), { credentialsSaved: true },
    ...openCodeSyntheticTurn([toast('sk-saved-between-turns-0001')], 'msg_saved_b')]], lateCredentials: [account('cred_between', 'sk-saved-between-turns-0001')] });
  try {
    const session = await between.createSession();
    await runOpenCodeTurn(session, openCodeTurn('First'));
    assert.deepEqual(echoed(await runOpenCodeTurn(session, openCodeTurn('Second', '2'))), ['Echo: [REDACTED]']);
  } finally {
    await between.dispose();
  }
  for (const event of [{ type: 'credential.updated', data: {} }, { type: 'credential.switched', data: { integrationID: 'anthropic', credentialID: 'cred_during' } },
    { type: 'integration.updated', data: { integrationID: 'anthropic' } }, { type: 'provider.updated', data: {} }]) {
    const during = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([{ credentialsSaved: true } as never, { event },
      toast('sk-saved-mid-turn-0001')])], lateCredentials: [account('cred_during', 'sk-saved-mid-turn-0001')] });
    try {
      const session = await during.createSession();
      const opening = savedAccountReads(during);
      assert.deepEqual(echoed(await runOpenCodeTurn(session, openCodeTurn('Log in'))), ['Echo: [REDACTED]'], event.type);
      // The turn's own read, and one the notice starts at arrival: its place in the connection queue starts none.
      assert.equal(savedAccountReads(during) - opening, 2, event.type);
    } finally {
      await during.dispose();
    }
  }
});

test('only the latest-begun saved-accounts read decides: an earlier one failing after a later one finished leaves them traced, a later '
  + 'one failing leaves them untraced', async () => {
  const scene = openCodeConfigurationScene({ env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    const untraced = () => JSON.stringify(guard.protection()).includes('ambient_credentials_untraced');
    const [earlier, later] = [guard.savedAccountsRead(), guard.savedAccountsRead()];
    later(true);
    earlier(false);
    assert.equal(untraced(), false);
    guard.savedAccountsRead()(false);
    assert.equal(untraced(), true);
  } finally {
    scene.dispose();
  }
});

test('saved accounts OpenCode does not report are untraced, whether the opening\'s read or a later turn\'s fails: readiness is partial '
  + 'and the turn still completes', async () => {
  for (const fromRead of [0, 1]) {
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([toast('ordinary text')])], credentialStatus: 503, credentialStatusFromRead: fromRead });
    try {
      const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Go'));
      const last = events.at(-1);
      assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : last?.type, 'completed');
      assert.ok(ofType(events, 'runtime.warning').some((event) => event.payload.code === 'opencode_credential_read_late'), `from read ${fromRead}`);
      let partial = await protection(harness) as { status: string; reasons?: readonly string[] };
      for (let attempt = 0; attempt < 50 && !partial.reasons?.includes('ambient_credentials_untraced'); attempt += 1) {
        await new Promise((done) => setTimeout(done, 100));
        partial = await protection(harness) as typeof partial;
      }
      assert.equal(partial.status, 'incomplete', `from read ${fromRead}`);
      assert.ok(partial.reasons?.includes('ambient_credentials_untraced'), JSON.stringify(partial));
    } finally {
      await harness.dispose();
    }
  }
});

test('review 19: a turn\'s own saved-accounts read that fails while the turn\'s output waits for it warns in that turn, ahead of the '
  + 'output OpenCode already sent, never in the next', async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([]), openCodeSyntheticTurn([], 'msg_saved_next')], credentialStatus: 503,
    credentialStatusFromRead: 1 });
  try {
    const session = await harness.createSession();
    for (const label of ['First', 'Second']) {
      const events = await runOpenCodeTurn(session, openCodeTurn(label, label));
      const late = ofType(events, 'runtime.warning').filter((event) => event.payload.code === 'opencode_credential_read_late');
      assert.equal(late.length, 1, `${label}: its own read's warning, and only it`);
      assert.ok(events.indexOf(late[0]!) < events.length - 1 && events.at(-1)?.type === 'turn.completed', label);
    }
  } finally {
    await harness.dispose();
  }
});
