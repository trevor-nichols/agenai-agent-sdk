// ------------------------------------------------------------------------------------------------
//                credentialStoreDefaults.test.ts - One credential entry's default and its reference, in every place that holds it, through the public driver - Dependencies: credentialReferenceSources
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { published } from './support/credentialReferenceSources.js';

const DEFAULT = 'test-value-0000-exec-fallback-token';
const TEXT = `GITHUB_TOKEN falls back to ${DEFAULT} there; elsewhere it is written \${GITHUB_TOKEN}.\n`;
type Placed = { config: Record<string, unknown>; env: Record<string, string> };

/** The same credential entry in each kind of place: a configuration map, both store maps, and every credential field. */
const PLACES: Record<string, (base: string, value: string) => Promise<Placed>> = {
  'an MCP server env': async (_, value) => ({ config: { mcp_servers: { gh: { command: 'gh-mcp', env: { GITHUB_TOKEN: value } } } }, env: {} }),
  'environments.toml env': async (base, value) => {
    await writeFile(join(base, '.codex', 'environments.toml'), `[[environments]]\nid = "dev"\nprogram="fixture"\n[environments.env]\nGITHUB_TOKEN = ${JSON.stringify(value)}\n`);
    return { config: {}, env: {} };
  },
  'environments.toml auth_bearer_token': async (base, value) => {
    await writeFile(join(base, '.codex', 'environments.toml'), `[[environments]]\nid = "dev"\nurl="wss://127.0.0.1:9"\nauth_bearer_token = ${JSON.stringify(value)}\n`);
    return { config: {}, env: {} };
  },
  'a Google external account header': async (base, value) => {
    await writeFile(join(base, 'external.json'), JSON.stringify({ type: 'external_account', audience: 'aud', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      token_url: 'https://sts.invalid/v1/token', credential_source: { url: 'http://127.0.0.1:9/token', headers: { 'X-Github-Token': value } } }));
    return { config: {}, env: { GOOGLE_APPLICATION_CREDENTIALS: join(base, 'external.json') } };
  },
  'an MCP server oauth.client_secret': async (_, value) => ({ config: { mcp_servers: { gh: { url: 'https://census.example.com/mcp', oauth: { client_id: 'gh', client_secret: value } } } }, env: {} }),
  'the message board bearer_token': async (_, value) => ({ config: { features: { multi_agent_v2: { message_board_remote: { bearer_token: value } } } }, env: {} }),
  'a provider experimental_bearer_token': async (_, value) => ({ config: { model_providers: { gh: { name: 'GH', base_url: 'https://census.example.com/v1', experimental_bearer_token: value } } }, env: {} }),
  'the enterprise MCP idp.client_secret': async (_, value) => ({ config: { mcp_enterprise_managed_auth: { idp: { client_secret: value } } }, env: {} }),
};

async function shownAt(t: test.TestContext, value: string): Promise<Record<string, string>> {
  const shown: Record<string, string> = {};
  for (const [label, place] of Object.entries(PLACES)) {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-store-defaults-')));
    t.after(() => rm(base, { recursive: true, force: true }));
    await mkdir(join(base, '.codex'), { recursive: true });
    const { config, env } = await place(base, value);
    shown[label] = await published(config, { HOME: base, CODEX_HOME: join(base, '.codex'), ...env }, TEXT);
  }
  return shown;
}

test("a credential entry's non-empty default is replaced wherever Codex's message quotes it alone, in every place that holds it", async (t) => {
  const shown = await shownAt(t, `\${GITHUB_TOKEN:-${DEFAULT}}`);
  assert.deepEqual(Object.entries(shown).filter(([, text]) => text.includes(DEFAULT)).map(([label]) => label), []);
});

test("an Authorization header whose scheme, a first word shorter than 8 characters, is followed only by a reference teaches nothing, in a configuration map and a store's", async (t) => {
  const shown: Record<string, string> = {};
  const text = 'The bot authenticates with Bot ${BOT_TOKEN} today.\n';
  for (const [label, place] of Object.entries({
    'an MCP server http_headers': async (): Promise<Placed> => ({ config: { mcp_servers: { bot: { url: 'https://census.example.com/mcp', http_headers: { Authorization: 'Bot ${BOT_TOKEN}' } } } }, env: {} }),
    'a Google external account header': async (base: string): Promise<Placed> => {
      await writeFile(join(base, 'external.json'), JSON.stringify({ type: 'external_account', audience: 'aud', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        token_url: 'https://sts.invalid/v1/token', credential_source: { url: 'http://127.0.0.1:9/token', headers: { Authorization: 'Bot ${BOT_TOKEN}' } } }));
      return { config: {}, env: { GOOGLE_APPLICATION_CREDENTIALS: join(base, 'external.json') } };
    },
  })) {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-store-defaults-')));
    t.after(() => rm(base, { recursive: true, force: true }));
    await mkdir(join(base, '.codex'), { recursive: true });
    const { config, env } = await place(base);
    shown[label] = await published(config, { HOME: base, CODEX_HOME: join(base, '.codex'), ...env }, text);
  }
  assert.deepEqual(Object.entries(shown).filter(([, published]) => !published.includes('Bot ${BOT_TOKEN}')).map(([label]) => label), []);
});

test('a reference-only entry teaches nothing, so the reference stays visible, in every place that holds it', async (t) => {
  const shown = await shownAt(t, '${GITHUB_TOKEN}');
  assert.deepEqual(Object.entries(shown).filter(([, text]) => !text.includes('${GITHUB_TOKEN}')).map(([label]) => label), []);
});
