// ------------------------------------------------------------------------------------------------
//                credentialTokenRequests.test.ts - What the MCP SDK's token requests send of Claude Code's stored secrets (K-L1)
// ------------------------------------------------------------------------------------------------
// Claude Code's bundled MCP SDK sends an MCP client's secret as `Basic btoa(client_id:client_secret)` or a `client_secret`
// form field, by the server's metadata, and a refresh token as a form field (ms001-lead-evidence.md C1). The client is the
// registered one, an `mcpOAuth` entry with its own client ID, or the configured one: the server's `oauth.clientId` with the
// `mcpOAuthClientConfig` secret, paired with every configured client ID of the server name its key gives (each loader in
// credentialLoaderPairs.test.ts, each pairing case in credentialPairCases.test.ts). Cross-app access and the gateways have their
// own files (credentialCrossAppRequests.test.ts, credentialGatewayRequests.test.ts).

import assert from 'node:assert/strict';
import test from 'node:test';

import { ambientTurn, assistantText, PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { assertCuts, assertSpellings, LATER, sdkSpellings, storeKey } from './support/tokenRequestStores.js';

type Client = Readonly<{ server: string; id?: string; secret: string; refresh?: string }>;
const REGISTERED: Client = { server: 'alpha', id: 'fixture client+1', secret: 'test-value-0000+/ =%&é-registered', refresh: 'test-value-0000+/ =%&-refresh' };
const SECOND: Client = { server: 'beta', id: 'second-client-0002', secret: 'test-value-0001/second=secret', refresh: 'test-value-0001+second refresh' };
const WIDE: Client = { server: 'wide', id: 'wide-client-0003', secret: 'test-value-0002 wide€ secret' };
const EMPTY: Client = { server: 'empty', id: '', secret: 'test-value-0003-empty-id-secret' };
const MISSING: Client = { server: 'missing', secret: 'test-value-0004-missing-id-secret' };
const remote = (server: string) => ({ type: 'http', url: `https://${server}.example.invalid/mcp` });

/** Two servers named `linear` on different endpoints: the user's, and the project's, whose header Claude expands from the launch. */
const USER_LINEAR = { ...remote('linear'), id: 'linear client+1', secret: 'test-value-0005+/ =%&-configured' };
const PROJECT_LINEAR = { type: 'http', url: 'https://linear-b.example.invalid/mcp', headers: { 'X-Team': '${LINEAR_TEAM}' },
  id: 'linear-project-0006', secret: 'test-value-0006 project/secret=%é' };
const TEAM = { LINEAR_TEAM: 'team-b' };
const definition = ({ type, url, headers, id }: { type: string; url: string; headers?: Record<string, string>; id: string }) =>
  ({ type, url, ...(headers ? { headers } : {}), oauth: { clientId: id } });

async function writeRegistered(home: string): Promise<void> {
  const record = (entry: Client) => ({ serverName: entry.server, serverUrl: remote(entry.server).url,
    ...(entry.id === undefined ? {} : { clientId: entry.id }), clientSecret: entry.secret, ...(entry.refresh ? { refreshToken: entry.refresh } : {}),
    expiresAt: LATER });
  await writeFiles(home, { '.claude/.credentials.json': {
    mcpOAuth: Object.fromEntries([REGISTERED, SECOND, WIDE, EMPTY, MISSING].map((entry) => [storeKey(entry.server, remote(entry.server)), record(entry)])),
  } });
}

test('a registered MCP client\'s secret and refresh token are replaced in every spelling the SDK sends, the Basic only with its own client ID', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeRegistered(home);
  const [registered, second, wide] = await Promise.all([sdkSpellings(REGISTERED.id, REGISTERED.secret, REGISTERED.refresh),
    sdkSpellings(SECOND.id, SECOND.secret, SECOND.refresh), sdkSpellings(WIDE.id, WIDE.secret)]);
  assert.equal(wide.basic, undefined, 'btoa refuses a code unit above U+00FF, so the SDK sends no Basic');
  const hidden = [registered.basic!, registered.secret, registered.refresh, second.basic!, second.secret, second.refresh, wide.secret];
  // Never sent: a secret beside another entry's client ID, and an entry whose client ID is empty or missing (Claude serves none).
  const shown = [btoa(`${SECOND.id}:${REGISTERED.secret}`), btoa(`${REGISTERED.id}:${SECOND.secret}`), btoa(`:${EMPTY.secret}`),
    btoa(`undefined:${MISSING.secret}`)];
  await assertSpellings(t, home, `registered ${REGISTERED.server} at ${remote(REGISTERED.server).url} as ${REGISTERED.id}`, hidden, shown);
});

test('a configured MCP client\'s secret is paired with every configured client ID of its server\'s name, whichever definition it was saved for', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, {
    '.claude/.credentials.json': { mcpOAuthClientConfig: {
      [storeKey('linear', USER_LINEAR)]: { clientSecret: USER_LINEAR.secret },
      [storeKey('linear', { ...PROJECT_LINEAR, headers: { 'X-Team': TEAM.LINEAR_TEAM } })]: { clientSecret: PROJECT_LINEAR.secret },
    } },
    '.claude/.claude.json': { mcpServers: { linear: definition(USER_LINEAR) } },
  });
  const [user, project] = await Promise.all([sdkSpellings(USER_LINEAR.id, USER_LINEAR.secret), sdkSpellings(PROJECT_LINEAR.id, PROJECT_LINEAR.secret)]);
  const hidden = [user.basic!, user.secret, project.basic!, project.secret, btoa(`${USER_LINEAR.id}:${PROJECT_LINEAR.secret}`),
    btoa(`${PROJECT_LINEAR.id}:${USER_LINEAR.secret}`)];
  const shown = [btoa(`${REGISTERED.id}:${USER_LINEAR.secret}`)];
  await assertSpellings(t, home, `linear at ${USER_LINEAR.url} as ${USER_LINEAR.id}, and at ${PROJECT_LINEAR.url} as ${PROJECT_LINEAR.id}`, hidden, shown,
    { project: { '.mcp.json': { mcpServers: { linear: definition(PROJECT_LINEAR) } } } }, {}, TEAM);
});

// A 72-byte ID spells a 96-character Base64 prefix, more than half of a Basic pairing it with a 12-byte secret.
const PUBLIC = { id: 'fixture-public-client-0007-'.padEnd(72, '0'), secret: 'test-value-8' };
const PREFIX = Buffer.from(PUBLIC.id).toString('base64');

/** A turn over a stored `linear` secret, with a long public client ID configured under `name` in the project's `.mcp.json`. */
async function publicTurn(t: Parameters<typeof temporaryDirectory>[0], name: string, text: string) {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/.credentials.json': { mcpOAuthClientConfig: { [storeKey('linear', remote('linear'))]: { clientSecret: PUBLIC.secret } } } });
  assert.ok(btoa(`${PUBLIC.id}:${PUBLIC.secret}`).startsWith(PREFIX) && PREFIX.length > btoa(`${PUBLIC.id}:${PUBLIC.secret}`).length / 2);
  const run = await ambientTurn(t, text, home, {}, {}, {}, {},
    { project: { '.mcp.json': { mcpServers: { [name]: definition({ ...remote('linear-b'), id: PUBLIC.id }) } } } });
  return assistantText(run.text);
}

test('a public client ID of another server name stays published where a stream ends on its Base64', { timeout: 60_000 }, async (t) => {
  assert.equal(await publicTurn(t, 'linear-b', `Public ${PREFIX}`), `Public ${PREFIX}`);
});

test('the documented cost: a same-name client ID is paired, so a field ending in its public Base64 is masked', { timeout: 60_000 }, async (t) => {
  const paired = btoa(`${PUBLIC.id}:${PUBLIC.secret}`);
  assert.equal(await publicTurn(t, 'linear', `Public ${PREFIX}`), `Public ${PLACEHOLDER}`);
  assert.equal(await publicTurn(t, 'linear', `Pair ${paired} end`), `Pair ${PLACEHOLDER} end`);
});

test('a registered client\'s Basic and refresh token are replaced from half their length where a stream ends or starts, and released below it', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeRegistered(home);
  const registered = await sdkSpellings(REGISTERED.id, REGISTERED.secret, REGISTERED.refresh);
  await assertCuts(t, home, [registered.basic!, registered.refresh]);
});
