// ------------------------------------------------------------------------------------------------
//                credentialAuthorizationHeaders.test.ts - The token after an Authorization header's first word, whatever it is, at every header site - Dependencies: credentialDifferential, displayScriptedTurns
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { replay } from './support/credentialDifferential.js';
import type { PlantedAnswer } from './support/displayPlanting.js';
import { configRead as recordedRead, messageTurn, streams } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';

const R = '[REDACTED]';

const configRead = (config: object): PlantedAnswer => recordedRead(() => config, {});
const provider = (extra: object) => ({ model_providers: { census: { name: 'Census', base_url: 'https://census.example.com/v1', ...extra } } });
const mcp = (extra: object) => ({ mcp_servers: { census: { url: 'https://census.example.com/mcp', ...extra } } });

/** What a turn streams through the public driver when Codex prints `text` in two deltas. */
async function published(answer: PlantedAnswer, text: string, env?: Readonly<Record<string, string>>) {
  const cut = Math.floor(text.length / 2);
  const run = await replay({
    policy: true, answers: { 'config/read': answer }, ...(env ? { env } : {}),
    turnsByPrompt: { auth: messageTurn([text.slice(0, cut), text.slice(cut)]) },
  }, async (codex) => (await playTurn(codex, 'auth')).published);
  return Object.values(streams(run.published)).join('');
}

// ------------------------------------------------------------------------------------------------
//                The Four Header Sites
// ------------------------------------------------------------------------------------------------

test('a model provider\'s http_headers: Authorization "Bot …" and Proxy-Authorization "SharedKey …" teach their token alone', async () => {
  const answer = configRead(provider({ http_headers: { Authorization: 'Bot test-value-0000-bot-token-1', 'Proxy-Authorization': 'SharedKey acct:test-value-0000-sig' } }));
  assert.equal(await published(answer, 'Tokens test-value-0000-bot-token-1 and acct:test-value-0000-sig.'), `Tokens ${R} and ${R}.`);
});

test('an MCP server\'s literal http_headers: Authorization "Key …" and a 13-character Bearer token under Proxy-Authorization teach their token alone', async () => {
  const answer = configRead(mcp({ http_headers: { Authorization: 'Key test-value-0000-mcp-key-01', 'Proxy-Authorization': 'Bearer t3st-v4l-0002' } }));
  assert.equal(await published(answer, 'Tokens test-value-0000-mcp-key-01 and t3st-v4l-0002.'), `Tokens ${R} and ${R}.`);
});

test('an MCP server\'s env_http_headers: Authorization filled with "Bot …" teaches its token alone', async () => {
  const answer = configRead(mcp({ env_http_headers: { Authorization: 'CENSUS_MCP_AUTH' } }));
  assert.equal(await published(answer, 'Token test-value-0000-env-bot-01.', { CENSUS_MCP_AUTH: 'Bot test-value-0000-env-bot-01' }), `Token ${R}.`);
});

test('OTEL_EXPORTER_OTLP_HEADERS: authorization=Bot … teaches its token alone, and Key … under another name does not', async () => {
  const env = { OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bot%20test-value-0000-otlp-bot-1,x-note=Key%20test-value-0000-otlp-note' };
  assert.equal(await published(configRead({}), 'Token test-value-0000-otlp-bot-1; note test-value-0000-otlp-note.', env),
    `Token ${R}; note test-value-0000-otlp-note.`);
});

// ------------------------------------------------------------------------------------------------
//                Other Names
// ------------------------------------------------------------------------------------------------

test('under another credential-term name only a genuine scheme counts: X-Api-Key "Bot …" is hidden whole, its token alone stays', async () => {
  const answer = configRead(provider({ http_headers: { Authorization: 'Bearer test-value-0000-bearer-01', 'X-Api-Key': 'Bot test-value-0000-xapikey' } }));
  const text = 'Bearer token test-value-0000-bearer-01; whole Bot test-value-0000-xapikey; alone test-value-0000-xapikey.';
  assert.equal(await published(answer, text), `Bearer token ${R}; whole ${R}; alone test-value-0000-xapikey.`);
});

test('under a credential-term name any genuine scheme, in any case, teaches its token alone at the floor', async () => {
  const answer = configRead(mcp({ http_headers: { 'X-Api-Key': 'digest t3st-v4l-01', 'X-Gateway-Token': 'NEGOTIATE t3st-v4l-02' } }));
  assert.equal(await published(answer, 'Tokens t3st-v4l-01 and t3st-v4l-02.'), `Tokens ${R} and ${R}.`);
});

test('under a name with no credential term only Bearer, Basic, Token, ApiKey, Api-Key, Api-Token or DPoP, as registered, teaches a 16-character token', async () => {
  const answer = configRead(mcp({ http_headers: {
    'X-Client': 'ApiKey test-value-0000-apikey-16', 'X-Proof': 'DPoP test-value-0000-dpop-proof',
    'X-Forward': 'bearer lowercase-token-0123456789', 'X-Short': 'Bearer short-token-123', 'X-Release-Note': 'Negotiate summarizer-for-release',
  } }));
  const text = 'Taught test-value-0000-apikey-16 and test-value-0000-dpop-proof; not lowercase-token-0123456789, short-token-123 or summarizer-for-release.';
  assert.equal(await published(answer, text), `Taught ${R} and ${R}; not lowercase-token-0123456789, short-token-123 or summarizer-for-release.`);
});

test('in a model provider\'s map an entry with no credential term is hidden whole, and Digest teaches no word of it alone', async () => {
  const answer = configRead(provider({ http_headers: { 'X-Release-Note': 'Digest summarizer-for-release-notes' } }));
  assert.equal(await published(answer, 'Note: Digest summarizer-for-release-notes; alone summarizer-for-release-notes.'),
    `Note: ${R}; alone summarizer-for-release-notes.`);
});

test('under a credential-term name the whole value stays a secret beside its scheme\'s token, at the literal, environment and OTLP sources', async () => {
  const answer = configRead(mcp({
    http_headers: { 'X-Db-Password': 'mutual octopus-river-literal', Authorization: 'Bearer test-value-0000-whole-bearer' },
    env_http_headers: { 'X-Db-Secret': 'CENSUS_DB_SECRET' },
  }));
  const env = { CENSUS_DB_SECRET: 'mutual octopus-river-filled', OTEL_EXPORTER_OTLP_HEADERS: 'x-db-password=mutual%20octopus-river-otlp' };
  const text = 'Whole mutual octopus-river-literal, Bearer test-value-0000-whole-bearer, mutual octopus-river-filled and mutual octopus-river-otlp.';
  assert.equal(await published(answer, text, env), `Whole ${R}, ${R}, ${R} and ${R}.`);
});

test('a referenced variable that holds only a scheme word is never learned', async () => {
  const answer = configRead(mcp({ bearer_token_env_var: 'CENSUS_SCHEME_BEARER', env_http_headers: { Authorization: 'CENSUS_SCHEME_HEADER' } }));
  const env = { CENSUS_SCHEME_BEARER: 'PrivateToken', CENSUS_SCHEME_HEADER: 'Negotiate', OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=Concealed' };
  const text = 'Words PrivateToken, Negotiate and Concealed stay.';
  assert.equal(await published(answer, text, env), text);
});

test('whichever branch learns a scheme\'s token, a reference\'s non-empty default stays a secret', async () => {
  const answer = configRead(mcp({ http_headers: { Authorization: 'Bearer ${CENSUS_TOKEN:-test-value-0000-default-secret}' } }));
  assert.equal(await published(answer, 'Default test-value-0000-default-secret.'), `Default ${R}.`);
});
