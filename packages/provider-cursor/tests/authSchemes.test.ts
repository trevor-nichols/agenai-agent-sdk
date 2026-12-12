// ------------------------------------------------------------------------------------------------
//                authSchemes.test.ts - Which auth schemes mark a token, and what an entry still protects
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CursorProviderOptions } from '../src/node/index.js';
import { createScriptedCursorSdk, loadCursorFixture, type CursorFixture } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';

const fixture = await loadCursorFixture();
const ordinary = 'public-fixture-value';
const url = 'https://example.invalid/mcp';

// The probe is printed in a shell result, the assistant text and the run's error.
function transcript(printed: string): CursorFixture {
  const text = `before ${printed} after ${ordinary}\n`;
  return { ...fixture, rows: [
    { source: 'delta', payload: { type: 'tool-call-completed', callId: 'shell', modelCallId: 'model', toolCall: {
      type: 'shell', args: { command: 'printf fixture' },
      result: { status: 'success', value: { exitCode: 0, signal: '', stdout: text, stderr: '', executionTime: 12 } },
    } } },
    { source: 'delta', payload: { type: 'text-delta', text } },
  ], result: { id: 'run-fixture', status: 'error', error: { message: text.trimEnd() } } };
}

async function publicCopies(printed: string, options: CursorProviderOptions, script = transcript(printed)) {
  const sdk = createScriptedCursorSdk(script);
  const { registry, instance } = await open({ settingSources: [], ...options, sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const rows = events(await collect(session.startTurn(turn).outputs));
    return [
      rows.flatMap((row) => row.type === 'content.delta' && row.payload.streamKind === 'assistant_text' ? [row.payload.delta] : []).join(''),
      rows.flatMap((row) => row.type === 'content.delta' && row.payload.streamKind === 'command_output' ? [row.payload.delta] : []).join(''),
      rows.find((row) => row.type === 'runtime.error')?.payload.error.message ?? '',
    ];
  } finally { await registry.dispose(); }
}

type Case = readonly [label: string, server: Record<string, unknown>, printed: string, hidden: boolean];
const relay = (server: Record<string, unknown>) => ({ relay: 'command' in server ? server : { url, ...server } });

async function expectCases(cases: readonly Case[], options: (server: Record<string, unknown>) => CursorProviderOptions | Promise<CursorProviderOptions>) {
  for (const [label, server, printed, hidden] of cases) {
    const copies = await publicCopies(printed, await options(server));
    const expected = `before ${hidden ? '[REDACTED]' : printed} after ${ordinary}`;
    assert.deepEqual(copies.map((copy) => copy.trimEnd()), [expected, expected, expected], label);
  }
}
const inline = (server: Record<string, unknown>): CursorProviderOptions => ({ mcpServers: relay(server) as never });

test('an Authorization or Proxy-Authorization header makes any first word the scheme, its token protected alone at the floor', async () => {
  await expectCases([
    ['Authorization: Bot', { headers: { Authorization: 'Bot T0-12345' } }, 'T0-12345', true],
    ['authorization: SharedKey', { headers: { authorization: 'SharedKey fixture:signature-0000' } }, 'fixture:signature-0000', true],
    ['PROXY-AUTHORIZATION: GenieKey', { headers: { 'PROXY-AUTHORIZATION': 'GenieKey G0-12345' } }, 'G0-12345', true],
    ['Authorization: bearer, any case', { headers: { Authorization: 'bearer B0-12345' } }, 'B0-12345', true],
    // Below the floor the whole value is protected, not the token alone.
    ['Authorization: Bot under the floor', { headers: { Authorization: 'Bot S0-1234' } }, 'S0-1234', false],
    ['Authorization: Bot under the floor, whole value', { headers: { Authorization: 'Bot S0-1234' } }, 'Bot S0-1234', true],
  ], inline);
});

test('an entry whose name has a credential term takes any genuine scheme in any case, at the floor', async () => {
  await expectCases([
    ['X-Service-Token: bearer', { headers: { 'X-Service-Token': 'bearer T1-12345' } }, 'T1-12345', true],
    ['API_SECRET: Negotiate', { command: 'mcp-remote', env: { API_SECRET: 'Negotiate N1-12345' } }, 'N1-12345', true],
    // Bot is no genuine scheme: the whole value is protected, its second word is not.
    ['X-Service-Token: Bot', { headers: { 'X-Service-Token': 'Bot B1-12345' } }, 'B1-12345', false],
  ], inline);
});

test('an entry whose whole value is only a genuine scheme name protects nothing', async (t) => {
  const env = (name: string, value: string) => ({ command: 'mcp-remote', env: { [name]: value } });
  await expectCases([
    ['AUTH_TYPE: negotiate', env('AUTH_TYPE', 'negotiate'), 'negotiate', false],
    ['X-Auth-Mode: Negotiate', { headers: { 'X-Auth-Mode': 'Negotiate' } }, 'Negotiate', false],
    ['X-Api-Key: Concealed', { headers: { 'X-Api-Key': 'Concealed' } }, 'Concealed', false],
    ['API_SECRET: CONCEALED', env('API_SECRET', 'CONCEALED'), 'CONCEALED', false],
    ['TOKEN_KIND: Signature', env('TOKEN_KIND', 'Signature'), 'Signature', false],
    ['TOKEN_KIND: AWS4-HMAC-SHA256', env('TOKEN_KIND', 'AWS4-HMAC-SHA256'), 'AWS4-HMAC-SHA256', false],
    // An unregistered word with at least eight characters is protected under a credential-term name.
    ['TOKEN_KIND: Api-Token', env('TOKEN_KIND', 'Api-Token'), 'Api-Token', true],
    ['Authorization: Negotiate, the scheme alone', { headers: { Authorization: 'Negotiate' } }, 'Negotiate', false],
    // A scheme name with more is still a secret under a credential-term name.
    ['AUTH_TYPE: negotiate-x1', env('AUTH_TYPE', 'negotiate-x1'), 'negotiate-x1', true],
    ['X-Api-Key: Negotiate and a token', { headers: { 'X-Api-Key': 'Negotiate tv-0000-neg' } }, 'Negotiate tv-0000-neg', true],
  ], inline);
  const user = templatedFile(t, { MS010_LITERAL_MODE: 'Negotiate' });
  await expectCases([['AUTH_MODE: ${MODE} holding a scheme name', env('AUTH_MODE', '${MS010_LITERAL_MODE}'), 'Negotiate', false]], user);
});

test('a header name ending -File, -Path or -Dir is a location name, not a credential-term name', async () => {
  await expectCases([
    ['X-Api-Key-File: Digest token', { headers: { 'X-Api-Key-File': 'Digest tv-0000-abcdefgh' } }, 'tv-0000-abcdefgh', false],
    ['X-Token-Path: a literal value', { headers: { 'X-Token-Path': 'tv-0000-token-path-value' } }, 'tv-0000-token-path-value', false],
    // The single-token branch still applies at 16 characters.
    ['X-Secret-Dir: Bearer token', { headers: { 'X-Secret-Dir': 'Bearer tv-0000-abcdefgh-16' } }, 'tv-0000-abcdefgh-16', true],
  ], inline);
});

test('a credential-term name keeps its whole value protected beside the token', async () => {
  const env = (name: string, value: string) => ({ command: 'mcp-remote', env: { [name]: value } });
  await expectCases([
    ['DB_PASSWORD: mutual octopus-river', env('DB_PASSWORD', 'mutual octopus-river'), 'mutual octopus-river', true],
    ['DB_PASSWORD: Basic horse-battery-staple', env('DB_PASSWORD', 'Basic horse-battery-staple'), 'Basic horse-battery-staple', true],
    ['X-Api-Key: token kitchen9', { headers: { 'X-Api-Key': 'token kitchen9' } }, 'token kitchen9', true],
    ['Authorization: an arbitrary first word', { headers: { Authorization: 'wJalrXUtnFEMI-0000 tv-0000-second' } },
      'wJalrXUtnFEMI-0000 tv-0000-second', true],
  ], inline);
});

test('elsewhere only a single-token scheme written as registered marks a token of 16 characters or more', async () => {
  const env = (name: string, value: string) => ({ command: 'mcp-remote', env: { [name]: value } });
  await expectCases([
    ['LABEL: ApiKey', env('LABEL', 'ApiKey fixture-api-key-token-0000'), 'fixture-api-key-token-0000', true],
    ['LABEL: DPoP', env('LABEL', 'DPoP fixture-dpop-token-0000'), 'fixture-dpop-token-0000', true],
    ['LABEL: bearer, not as registered', env('LABEL', 'bearer fixture-lowercase-bearer-0'), 'fixture-lowercase-bearer-0', false],
    ['LABEL: Bearer under 16', env('LABEL', 'Bearer fixture-short'), 'fixture-short', false],
    ['X-Team-Note: Bot', { headers: { 'X-Team-Note': 'Bot fixture-team-note-0000' } }, 'fixture-team-note-0000', false],
    ['X-Title: Codex Assistant', { headers: { 'X-Title': 'Codex Assistant' } }, 'Assistant', false],
    ['LABEL: Codex Assistant', env('LABEL', 'Codex Assistant'), 'Assistant', false],
    // Challenge and parameter schemes are ordinary words here.
    ['X-Release-Note: Digest', { headers: { 'X-Release-Note': 'Digest summarizer-for-release-notes' } }, 'summarizer-for-release-notes', false],
    ['X-Mode: Negotiate', { headers: { 'X-Mode': 'Negotiate content-negotiation-default' } }, 'content-negotiation-default', false],
    ['X-Pairing: Mutual', { headers: { 'X-Pairing': 'Mutual friends-of-the-project' } }, 'friends-of-the-project', false],
    ['X-Display: Concealed', { headers: { 'X-Display': 'Concealed spoilers-for-season-two' } }, 'spoilers-for-season-two', false],
    ['X-Tone: vapid', { headers: { 'X-Tone': 'vapid marketing-copy-detector' } }, 'marketing-copy-detector', false],
    ['SUMMARY_STYLE: digest', env('SUMMARY_STYLE', 'digest weekly-engineering-updates'), 'weekly-engineering-updates', false],
    ['TLS_MODE: mutual', env('TLS_MODE', 'mutual require-client-certificate'), 'require-client-certificate', false],
    ['PLAN: basic', env('PLAN', 'basic enterprise-trial-plan'), 'enterprise-trial-plan', false],
    ['LIMITS: token', env('LIMITS', 'token per-minute-rate-limits'), 'per-minute-rate-limits', false],
  ], inline);
});

// Cursor substitutes the references in a user file and a local plugin's MCP file.
function templatedFile(t: TestContext, variables: Readonly<Record<string, string>>, source: 'user' | 'plugins' = 'user') {
  const prior = Object.fromEntries(Object.keys(variables).map((name) => [name, process.env[name]]));
  Object.assign(process.env, variables);
  const plugin = join(process.env.HOME!, '.cursor/plugins/local/probe');
  const file = source === 'user' ? join(process.env.HOME!, '.cursor/mcp.json') : join(plugin, '.mcp.json');
  t.after(async () => {
    for (const [name, value] of Object.entries(prior)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(source === 'user' ? file : plugin, { recursive: true, force: true });
  });
  return async (server: Record<string, unknown>) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ mcpServers: relay(server) }));
    return { settingSources: [source] } as CursorProviderOptions;
  };
}

test('the variables an entry references stay protected when its scheme token is learned, unless one with an ordinary name holds only the scheme word', async (t) => {
  const variables = { MS010_SCHEME_SIG: 'tv-0000-sig-part', MS010_SCHEME_ID: 'tv-0000-id-part',
    MS010_SCHEME_PART: 'tv-0000-part-two', MS010_SCHEME_BODY: 'tv-0000-b', MS010_SCHEME_PW: 'tv-0000-pw-part',
    MS010_SCHEME_WORD: 'GenieKey', MS010_SCHEME_NEG: 'Negotiate ', MS010_SCHEME_KEY_ID: 'tv-0000-key-id-secret',
    MS010_SCHEME_KEY_SECRET: 'tv-0000-key-secret' };
  // Each variable fills only part of a token.
  const user = templatedFile(t, variables);
  await expectCases([
    ['Authorization: SharedKey account:${SIG}', { headers: { Authorization: 'SharedKey fixtureaccount:${MS010_SCHEME_SIG}' } }, variables.MS010_SCHEME_SIG, true],
    ['Authorization: Bot ${ID}.${PART}', { headers: { Authorization: 'Bot ${MS010_SCHEME_ID}.${MS010_SCHEME_PART}' } }, variables.MS010_SCHEME_PART, true],
    ['Authorization: Bearer sk-${BODY}', { headers: { Authorization: 'Bearer sk-${MS010_SCHEME_BODY}' } }, variables.MS010_SCHEME_BODY, true],
    ['API_AUTH: DPoP ${ID}:${PW}', { command: 'mcp-remote', env: { API_AUTH: 'DPoP ${MS010_SCHEME_ID}:${MS010_SCHEME_PW}' } }, variables.MS010_SCHEME_PW, true],
    ['Authorization: ${WORD} token, the token', { headers: { Authorization: '${MS010_SCHEME_WORD} tv-0000-gk' } }, 'tv-0000-gk', true],
    ['Authorization: ${WORD} token, the scheme word', { headers: { Authorization: '${MS010_SCHEME_WORD} tv-0000-gk' } }, 'GenieKey', false],
    ['API_AUTH: ${NEG}token, the scheme word with a trailing space', { command: 'mcp-remote', env: { API_AUTH: '${MS010_SCHEME_NEG}tv-0000-neg-token' } },
      'Negotiate', false],
    // A credential term in the variable's own name keeps it learned in the scheme position.
    ['Authorization: ${KEY_ID} ${KEY_SECRET}, KEY_ID', { headers: { Authorization: '${MS010_SCHEME_KEY_ID} ${MS010_SCHEME_KEY_SECRET}' } },
      variables.MS010_SCHEME_KEY_ID, true],
  ], user);
});

test('a variable holding only a genuine scheme name is never learned, whatever its name', async (t) => {
  const variables = { MS010_TOKEN_TYPE: 'Bearer', MS010_TOKEN: 'tv-0000-marked-plugin-token', MS010_AUTH_SCHEME: 'negotiate',
    MS010_KEY_PATH: 'GenieKey' };
  // Cursor marks MS010_TOKEN_TYPE and MS010_KEY_PATH secret, because a plugin variable's name has TOKEN or KEY.
  const plugin = templatedFile(t, variables, 'plugins');
  const marked = { headers: { Authorization: '${MS010_TOKEN_TYPE} ${MS010_TOKEN}' } };
  await expectCases([
    ['plugin Authorization: ${TOKEN_TYPE} ${TOKEN}, the scheme name', marked, 'Bearer', false],
    ['plugin Authorization: ${TOKEN_TYPE} ${TOKEN}, the token', marked, variables.MS010_TOKEN, true],
    ['plugin Authorization: ${AUTH_SCHEME} token, a lowercase scheme name under a credential name',
      { headers: { Authorization: '${MS010_AUTH_SCHEME} tv-0000-neg-token' } }, 'negotiate', false],
    // Cursor's marking wins over a location name for any other scheme word.
    ['plugin Authorization: ${KEY_PATH} token, a marked location-named variable',
      { headers: { Authorization: '${MS010_KEY_PATH} ' + variables.MS010_TOKEN } }, 'GenieKey', true],
  ], plugin);
});

test('a templated credential-named entry protects its whole expanded value, whether or not a scheme matched', async (t) => {
  const variables = { MS010_WHOLE_SHORT: 'tv-0007', MS010_WHOLE_SUFFIX: 'tv-0000-db-suffix' };
  const user = templatedFile(t, variables);
  await expectCases([
    // A 7-character token is under the floor, so only the whole value marks it.
    ['Authorization: Bot ${SHORT}', { headers: { Authorization: 'Bot ${MS010_WHOLE_SHORT}' } }, 'Bot ' + variables.MS010_WHOLE_SHORT, true],
    ['X-Db-Password: hunter2-${X}', { headers: { 'X-Db-Password': 'hunter2-${MS010_WHOLE_SUFFIX}' } },
      'hunter2-' + variables.MS010_WHOLE_SUFFIX, true],
  ], user);
});

test("D56's view-end threshold counts an Authorization header's token, whatever its scheme", async () => {
  const text = (printed: string): CursorFixture => ({ ...fixture, rows: [{ source: 'delta', payload: { type: 'text-delta', text: `note: ${printed}` } }] });
  const options = inline({ headers: { Authorization: 'Bot S0-1234' } });
  // Bot S0-1234 is 11 characters with a 7-character token, so a pending run needs 8 to be masked.
  for (const [tail, shown] of [['Bot S0', 'Bot S0'], ['Bot S0-', 'Bot S0-'], ['Bot S0-1', '[REDACTED]']] as const) {
    const [assistant] = await publicCopies(tail, options, text(tail));
    assert.equal(assistant, `note: ${shown}`, tail);
  }
});
