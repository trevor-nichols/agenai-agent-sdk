// ------------------------------------------------------------------------------------------------
//                credentialSources.test.ts - Every credential learning path takes the one module's value rules
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cursorCredentialSources, type CursorCredentialSource } from '../src/node/credentialValues.js';
import type { CursorProviderOptions, CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { authDataDir, authStore, publishPastStore } from './support/mcpAuthStore.js';
import { payload } from './support/mcpFixtures.js';
import { compatibility } from './support/recordings.js';

const sources = fileURLToPath(new URL('../src/node/', import.meta.url));
const reference = '${MS010_CENSUS_UNSET}';

// The call through which each learning path takes the value rules.
const census: Readonly<Record<CursorCredentialSource, readonly [file: string, call: string]>> = {
  'mcp-configuration': ['mcpCredentials.ts', 'cursorPassedThrough('],
  'mcp-auth-store': ['mcpAuthStore.ts', "'mcp-auth.json': 'mcp-auth-store'"],
  'mcp-inline-auth-store': ['mcpAuthStore.ts', "'mcp-inline-auth.json': 'mcp-inline-auth-store'"],
  'sdk-auth-store': ['sdkAuthStore.ts', "cursorLearnedForms('sdk-auth-store'"],
  'key-environment': ['credentials.ts', "cursorLearnedForms('key-environment'"],
  'api-key-option': ['credentials.ts', "cursorLearnedForms('api-key-option'"],
  'login-key': ['credentials.ts', "cursorLearnedForms('login-key'"],
  'inference-proxy': ['credentials.ts', "cursorLearnedForms('inference-proxy'"],
};

test('the census names every credential source and every reader of raw credential forms', async () => {
  assert.deepEqual(Object.keys(census).sort(), [...cursorCredentialSources].sort());
  for (const [source, [file, call]] of Object.entries(census)) {
    assert((await readFile(join(sources, file), 'utf8')).includes(call), `${source}: ${file} calls ${call}`);
  }
  const readers: string[] = [];
  for (const file of (await readdir(sources)).filter((name) => name.endsWith('.ts') && name !== 'credentialValues.ts')) {
    if (/\bcursorLearnedForms\(/u.test(await readFile(join(sources, file), 'utf8'))) readers.push(file);
  }
  assert.deepEqual(readers.sort(), ['credentials.ts', 'mcpAuthStore.ts', 'sdkAuthStore.ts']);
});

async function printed(text: string, options: CursorProviderOptions, sdk = createScriptedCursorSdk({ ...compatibility,
  rows: [{ source: 'delta', payload: { type: 'text-delta', text } }] })) {
  const { registry, instance } = await open({ settingSources: [], ...options, sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    return events(await collect(session.startTurn(turn).outputs)).flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
  } finally { await registry.dispose(); }
}

function environment(t: TestContext, name: string, value: string) {
  const prior = process.env[name];
  process.env[name] = value;
  t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
}

async function loggedIn(text: string, key: string) {
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [{ source: 'delta', payload: { type: 'text-delta', text } }] });
  let status: 'logged-in' | 'logged-out' = 'logged-out';
  const port: CursorSdkModule = { ...sdk, getDefaultSdkAuthPath: () => '/tmp/cursor-ms010-census-auth/auth.json',
    Cursor: { ...sdk.Cursor, auth: {
      async status() { return status === 'logged-in' ? { status, backendUrl: 'https://api2.cursor.sh', apiKeyExpiresAtMs: Date.now() + 60_000 } : { status }; },
      async login() { status = 'logged-in'; return { apiKey: key, apiKeyExpiresAtMs: Date.now() + 60_000 }; },
      async logout() { status = 'logged-out'; },
    } } };
  const { registry, instance } = await open({ credentials: 'harness-login', settingSources: [], sdk: async () => port });
  try {
    const login = instance.adapter.authentication;
    if (login.kind !== 'supported') throw new Error('The stored-login route offers a login.');
    await collect(login.start({ attemptId: 'attempt:census', flow: 'browser' }));
    const session = await instance.adapter.createSession(sessionInput);
    return events(await collect(session.startTurn(turn).outputs)).flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
  } finally { await registry.dispose(); }
}

// Each source learns a literal and never learns reference syntax Cursor passes unexpanded.
const fixtures: Readonly<Record<CursorCredentialSource, (t: TestContext, value: string, echo?: string) => Promise<string>>> = {
  'mcp-configuration': (_t, value, echo = value) => printed(`value ${echo}\n`, { mcpServers: { relay: { command: 'mcp-relay', env: { RELAY_TOKEN: value } } } }),
  'mcp-auth-store': async (t, value, echo = value) => {
    await authStore(t, authDataDir(), 'census-project', JSON.stringify({ relay: { tokens: { access_token: value } } }));
    return (await publishPastStore(echo)).text;
  },
  'mcp-inline-auth-store': async (t, value, echo = value) => {
    await authStore(t, authDataDir(), 'census-inline', JSON.stringify({ relay: { tokens: { access_token: value } } }), 'mcp-inline-auth.json');
    return (await publishPastStore(echo)).text;
  },
  'sdk-auth-store': async (t, value, echo = value) => {
    const store = join(process.env.HOME!, '.cursor', 'sdk', 'auth.json');
    await mkdir(dirname(store), { recursive: true });
    t.after(() => rm(dirname(store), { recursive: true, force: true }));
    await writeFile(store, JSON.stringify({ version: 1, apiKey: value }));
    return (await publishPastStore(echo)).text;
  },
  'key-environment': (t, value, echo = value) => {
    environment(t, 'CURSOR_API_KEY', value);
    return printed(`value ${echo}\n`, { credentials: 'harness-login' });
  },
  'api-key-option': (_t, value, echo = value) => printed(`value ${echo}\n`, { credentials: { apiKey: value } }),
  'login-key': (_t, value, echo = value) => loggedIn(`value ${echo}\n`, value),
  'inference-proxy': (t, value, echo = value) => {
    environment(t, 'INFERENCE_PROXY_JWT', value);
    return printed(`value ${echo}\n`, {});
  },
};

// Reference syntax is judged only in configured text Cursor expands or sends as text; a stored
// token, a key or a login key is sent as written, so one shaped like a reference is a literal.
test('every credential source learns literals, and only configured text judges reference syntax', async (t) => {
  assert.deepEqual(Object.keys(fixtures).sort(), [...cursorCredentialSources].sort());
  for (const source of cursorCredentialSources) {
    const store = source.endsWith('store');
    const hidden = store ? payload('[REDACTED]') : 'value [REDACTED]\n';
    await t.test(`${source}: a literal`, async (row) => {
      assert.equal(await fixtures[source](row, `tv-0000-census-${source}`), hidden);
    });
    // Cursor never sends an inference proxy token that starts with `$`, so there is none to learn.
    // Credential values retain reference-shaped bytes. The only MCP syntax exemption is braced.
    for (const shaped of [reference, '$MS010_CENSUS_UNSET', '${MS010_CENSUS_UNSET} ${MS010_CENSUS_UNSET_B}', 'Bearer ${MS010_CENSUS_UNSET}']) {
      await t.test(`${source}: reference-shaped value ${shaped}`, async (row) => {
        const visible = (source === 'mcp-configuration' && shaped.includes('${'))
          || (source === 'inference-proxy' && shaped.startsWith('$'));
        assert.equal(await fixtures[source](row, shaped), visible ? `value ${shaped}\n` : hidden);
      });
    }
  }
});

test('resolved values stay raw when learned from read-back or another raw credential route', async (t) => {
  const fallback = 'fixture-nested-default-0000';
  const inherited = `prefix-\${MS010_READBACK_UNSET:-${fallback}}-suffix`;
  const ordinary = `, then keep ${fallback} visible.`;
  for (const source of cursorCredentialSources) {
    if (source === 'mcp-configuration') continue;
    await t.test(source, async (row) => {
      const expected = '[REDACTED]' + ordinary;
      assert.equal(await fixtures[source](row, inherited, inherited + ordinary),
        source.endsWith('store') ? payload(expected) : `value ${expected}\n`);
    });
  }
});

test('JSON credential stores keep the written form of secrets and the ordinary spelling of metadata', async (t) => {
  const token = 'fixture/store-token-0000';
  const written = 'fixture\\u002fstore-token-0000';
  const ordinary = 'N\\u0065gotiate';
  const text = `Read ${token} and ${written}, keep Negotiate and ${ordinary} visible.`;
  const expected = payload(`Read [REDACTED] and [REDACTED], keep Negotiate and ${ordinary} visible.`);
  const encode = (document: unknown) => JSON.stringify(document).replace(token, written).replace('Negotiate', ordinary);
  for (const name of ['mcp-auth.json', 'mcp-inline-auth.json']) await t.test(name, async (row) => {
    await authStore(row, authDataDir(), 'written-spellings', encode({ relay: { tokens: { access_token: token, token_type: 'Negotiate' } } }), name);
    assert.equal((await publishPastStore(text)).text, expected);
  });
  await t.test('SDK auth.json', async (row) => {
    const store = join(process.env.HOME!, '.cursor', 'sdk', 'auth.json');
    await mkdir(dirname(store), { recursive: true });
    row.after(() => rm(dirname(store), { recursive: true, force: true }));
    await writeFile(store, encode({ version: 1, apiKey: token, email: 'Negotiate' }));
    assert.equal((await publishPastStore(text)).text, expected);
  });
});
