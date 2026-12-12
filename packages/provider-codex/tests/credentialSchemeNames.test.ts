// ------------------------------------------------------------------------------------------------
//                credentialSchemeNames.test.ts - A scheme name alone is a public word wherever it is written, a location name is no credential name, and a view's end counts a scheme value's token - Dependencies: credentialDifferential, displayScriptedTurns, environmentsToml
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { parseCodexEnvironmentsToml } from '../src/node/environmentsToml.js';
import { replay } from './support/credentialDifferential.js';
import { configRead as recordedRead, messageTurn, streams } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';

const R = '[REDACTED]';
const T16 = 'tv-0000-sixteen0';

/**
 * Where an entry `name = value` can sit. P: a model provider's `http_headers`; PE: its `env_http_headers`; M: an MCP
 * server's literal `http_headers`; E: its `env_http_headers`; O: `OTEL_EXPORTER_OTLP_HEADERS`; S: a stdio MCP server's
 * literal `env`; X: `shell_environment_policy.set`; F: an MCP server's forwarded `env_vars`; V: the process environment.
 */
type Source = 'P' | 'PE' | 'M' | 'E' | 'O' | 'S' | 'X' | 'F' | 'V';
const HEADERS: readonly Source[] = ['P', 'PE', 'M', 'E', 'O'];

function placed(source: Source, name: string, value: string): { config: object; env: Record<string, string> } {
  const provider = (extra: object) => ({ model_providers: { census: { name: 'Census', base_url: 'https://census.example.com/v1', ...extra } } });
  const mcp = (extra: object) => ({ mcp_servers: { census: { url: 'https://census.example.com/mcp', ...extra } } });
  const filler = 'CENSUS_SCHEME_FILLED';
  switch (source) {
    case 'P': return { config: provider({ http_headers: { [name]: value } }), env: {} };
    case 'PE': return { config: provider({ env_http_headers: { [name]: filler } }), env: { [filler]: value } };
    case 'M': return { config: mcp({ http_headers: { [name]: value } }), env: {} };
    case 'E': return { config: mcp({ env_http_headers: { [name]: filler } }), env: { [filler]: value } };
    case 'O': return { config: {}, env: { OTEL_EXPORTER_OTLP_HEADERS: `${name}=${value}` } };
    case 'S': return { config: { mcp_servers: { census: { command: 'census-mcp', env: { [name]: value } } } }, env: {} };
    case 'X': return { config: { shell_environment_policy: { set: { [name]: value } } }, env: {} };
    case 'F': return { config: { mcp_servers: { census: { command: 'census-mcp', env_vars: [name] } } }, env: { [name]: value } };
    case 'V': return { config: {}, env: { [name]: value } };
  }
}

/** What a turn streams through the public driver when Codex prints `text` in two deltas, the entry in place. */
async function published(source: Source, name: string, value: string, text: string): Promise<string> {
  const { config, env } = placed(source, name, value);
  const cut = Math.floor(text.length / 2);
  const run = await replay({
    policy: true, answers: { 'config/read': recordedRead(() => config, {}) }, env,
    turnsByPrompt: { scheme: messageTurn([text.slice(0, cut), text.slice(cut)]) },
  }, async (codex) => (await playTurn(codex, 'scheme')).published);
  return Object.values(streams(run.published)).join('');
}

/** Each `[source, name, value, text, expected]` whose publication differs. */
async function differing(cases: readonly (readonly [Source, string, string, string, string])[]): Promise<string[]> {
  const wrong: string[] = [];
  for (const [source, name, value, text, expected] of cases) {
    const shown = await published(source, name, value, text);
    if (shown !== expected) wrong.push(`${source} ${name}=${JSON.stringify(value)}: ${JSON.stringify(shown)}`);
  }
  return wrong;
}

test('a value that is exactly a scheme name, written literally or filled from a variable, masks that word nowhere, whatever names it', async () => {
  const prose = 'We will negotiate the contract; Negotiate, Concealed, SCRAM-SHA-256, Signature and PrivateToken are scheme names.';
  const entries: readonly (readonly [Source, string, string])[] = [
    ['S', 'AUTH_TYPE', 'negotiate'], ['S', 'TOKEN_TYPE', 'Concealed'], ['X', 'CURL_AUTH', 'Negotiate'],
    ['M', 'X-Auth-Mode', 'Negotiate'], ['M', 'Authorization', 'Negotiate'], ['P', 'Authorization', 'SCRAM-SHA-256'],
    ['F', 'AUTH_TYPE', 'negotiate'], ['E', 'X-Auth-Mode', 'Concealed'], ['O', 'x-auth-mode', 'Signature'], ['V', 'GITHUB_TOKEN', 'PrivateToken'],
  ];
  assert.deepEqual(await differing(entries.map(([source, name, value]) => [source, name, value, prose, prose])), []);
  const toml = parseCodexEnvironmentsToml('[[environments]]\nid = "first"\nprogram="fixture"\n[environments.env]\nAUTH_TYPE = "negotiate"\nTOKEN_TYPE = "Concealed"\n');
  assert.deepEqual(toml.inferred, []);
});

test("a service's own scheme word is no genuine scheme: written whole as a credential entry's value, it is learned as any value is", async () => {
  assert.deepEqual(await differing([['P', 'Authorization', 'GenieKey', 'Opsgenie uses GenieKey.', 'Opsgenie uses [REDACTED].']]), []);
});

test('a location name is no credential name for the scheme branches: API_KEY_FILE and X-Api-Key-File "Digest …" teach no token', async () => {
  const text = `Path token ${T16} stays.`;
  assert.deepEqual(await differing([
    ...(['S', 'X', 'F'] as const).map((source) => [source, 'API_KEY_FILE', `Digest ${T16}`, text, text] as const),
    ...(['M', 'E', 'O'] as const).map((source) => [source, 'X-Api-Key-File', `Digest ${T16}`, text, text] as const),
  ]), []);
});

test("at a view's end a scheme value counts only its token's half, by whichever branch read the scheme (D56)", async () => {
  const kept = (tail: string) => [`note: ${tail}`, `note: ${tail}`] as const;
  const hidden = (tail: string) => [`note: ${tail}`, `note: ${R}`] as const;
  const at = (sources: readonly Source[], name: string, value: string, [text, expected]: readonly [string, string]) =>
    sources.map((source) => [source, name, value, text, expected] as const);
  assert.deepEqual(await differing([
    ...at(['M', 'P'], 'X-Api-Key', 'Digest tv-0007', kept('Digest ')), ...at(['M', 'P'], 'X-Api-Key', 'Digest tv-0007', kept('Digest tv-')),
    ...at(['M', 'P'], 'X-Api-Key', 'Digest tv-0007', hidden('Digest tv-0')),
    ...at(HEADERS, 'Authorization', 'Bot S0-1234', kept('Bot S0-')), ...at(HEADERS, 'Authorization', 'Bot S0-1234', hidden('Bot S0-1')),
    ...at(HEADERS, 'Authorization', 'Bot tv-0000A', kept('Bot tv-')), ...at(HEADERS, 'Authorization', 'Bot tv-0000A', hidden('Bot tv-0')),
    ...at(['M', 'P'], 'X-Api-Key', `bearer ${T16}`, kept(`bearer ${T16.slice(0, 7)}`)),
    ...at(['M', 'P'], 'Authorization', `Bearer ${T16}`, kept(`Bearer ${T16.slice(0, 7)}`)),
    ...at(['M', 'P'], 'Authorization', `Bearer ${T16}`, hidden(`Bearer ${T16.slice(0, 8)}`)),
  ]), []);
});

test('a public scheme stays visible when explicitly declared', async () => {
  const run = await replay({
    policy: true, env: {}, extraSecretValues: ['Concealed'],
    answers: { 'config/read': recordedRead(() => ({ mcp_servers: { archive: { command: 'archive-mcp', env: { ARCHIVE_PHRASE: 'Concealed' } } } }), {}) },
    turnsByPrompt: { declared: messageTurn(['The archive phrase ', 'is Concealed.\n']) },
  }, async (codex) => (await playTurn(codex, 'declared')).published);
  assert.equal(Object.values(streams(run.published)).join(''), 'The archive phrase is Concealed.\n');
  assert.deepEqual([...createCodexCredentialSet({ values: ['Bearer'], extraSecretValues: ['Mutual', ' Digest ', 'Token'] }).values()].sort(),
    ['Token']);
});

test("at a store's header list a view's end counts a scheme value's token's half too (environments.toml, D56)", () => {
  const set = createCodexCredentialSet();
  const toml = parseCodexEnvironmentsToml('[[environments]]\nid = "first"\nprogram="fixture"\n[environments.env]\nAUTH_TOKEN = "Digest tv-0007"\nDB_PASSWORD = "mutual octopus-river"\n');
  set.learnStored(toml.inferred, undefined, toml.schemes, 'configured');
  assert.deepEqual(['note: Digest ', 'note: Digest tv-', 'note: Digest tv-0', 'note: mutual octo', 'note: mutual octopus'].map((text) => set.replace(text)),
    ['note: Digest ', 'note: Digest tv-', `note: ${R}`, 'note: mutual octo', `note: ${R}`]);
});
