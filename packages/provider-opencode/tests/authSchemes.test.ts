// ------------------------------------------------------------------------------------------------
//                authSchemes.test.ts - Which scheme's token is a credential, by the header that carries it (reviews 26 B and 27 B, Cursor's 34, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

/**
 * A turn printing `text`, with `headers` on an MCP server of the inline configuration (or the MCP servers `mcp`) and
 * `env` in OpenCode's environment; OpenCode reports the inline document substituted, as it does, unless `reported` is false.
 */
async function published(headers: Readonly<Record<string, string>>, text: string, env: Readonly<Record<string, string>> = {},
  mcp: unknown = { search: { type: 'remote', url: 'https://search.invalid/mcp', headers } }, reported = true) {
  const written = JSON.stringify({ mcp });
  const substituted = JSON.parse(Object.entries(env).reduce((json, [name, value]) => json.replaceAll(`{env:${name}}`, value), written));
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_auth_scheme', ordinal: 0 };
  const harness = await createOpenCodeHarness({ config: reported ? [{ type: 'document', info: substituted }] : [], events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } }, { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ])] } as never, { driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', OPENCODE_CONFIG_CONTENT: written, ...env } } });
  try {
    const output = JSON.stringify(await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Which key does search use?')));
    assert.ok(output.includes('That is what the search server uses.'), 'the turn published its text');
    return output;
  } finally {
    await harness.dispose();
  }
}
const printed = (token: string) => `$ jq -r '.mcp.search.headers' <<< "$OPENCODE_CONFIG_CONTENT"\n${token}\nThat is what the search server uses.`;

const CASES = [...['Bearer', 'ApiKey', 'Api-Token', 'Digest', 'DPoP', 'Negotiate'].map((scheme) => ({ header: 'Authorization', scheme,
  token: `test-value-0000-${scheme.toLowerCase()}-0123456789abcdef` })),
  // Any first word in these headers, its token at the 8-character floor.
  ...['Bot', 'SharedKey', 'GenieKey', 'Splunk'].map((scheme) => ({ header: 'Authorization', scheme, token: `tv0000${scheme.slice(0, 4).toLowerCase()}` })),
  { header: 'Proxy-Authorization', scheme: 'SharedKey', token: 'tv0000prox' },
  // Under a credential-named header, any genuine scheme in any case, at the floor.
  { header: 'X-Search-Auth', scheme: 'negotiate', token: 'tv0000nego' },
  // Elsewhere, a distinct scheme as registered, at 16 characters.
  { header: 'X-Upstream', scheme: 'Bearer', token: 'test-value-0000-upstream-0123' }];

for (const { header, scheme, token } of CASES) {
  test(`a literal "${header}: ${scheme} <token>" MCP header: the token printed alone reaches no public output`, { timeout: 30_000 }, async () => {
    assert.ok(!(await published({ [header]: `${scheme} ${token}` }, printed(token))).includes(token), `${scheme}: the token was published`);
  });
}

test('an ordinary word leading a header no credential term names teaches nothing: "X-Title: Digest summarizer-for-release-notes" stays text', { timeout: 30_000 }, async () => {
  assert.ok((await published({ 'X-Title': 'Digest summarizer-for-release-notes' }, printed('summarizer-for-release-notes'))).includes('summarizer-for-release-notes'));
});

// A variable filling part of a scheme's token: learned alone by what it substituted, whichever branch learned the token.
for (const [header, scheme] of [['Authorization', 'Bot'], ['X-Search-Key', 'negotiate'], ['X-Upstream', 'Bearer']] as const) {
  test(`a variable filling part of the token after "${header}: ${scheme}" is protected printed alone`, { timeout: 30_000 }, async () => {
    const part = 'tv0000-env-part';
    const output = await published({ [header]: `${scheme} {env:SEARCH_TOKEN_PART}-0123456789abcdef` }, printed(part), { SEARCH_TOKEN_PART: part });
    assert.ok(!output.includes(part), 'the referenced variable\'s value was published');
  });
}

// Cursor's review 35: a credential-named entry keeps its whole value beside the scheme's token, so no word of it shows.
const DATABASE = { db: { type: 'local', command: ['db-mcp'], environment: { DB_PASSWORD: 'mutual octopus-river' } } };
for (const [label, headers, value, mcp] of [['an MCP environment\'s DB_PASSWORD', {}, 'mutual octopus-river', DATABASE],
  ['an X-Db-Password header', { 'X-Db-Password': 'mutual octopus-river' }, 'mutual octopus-river', undefined],
  ['an Authorization header', { Authorization: 'Splunk tv0000splk' }, 'Splunk tv0000splk', undefined]] as const) {
  test(`${label} printed whole, a scheme word leading it, publishes no word of it`, { timeout: 30_000 }, async () => {
    const output = await published(headers, printed(value), {}, mcp);
    assert.ok(!output.includes(value.split(' ')[0]!) && !output.includes(value.split(' ')[1]!), `${label}: part of the value was published`);
  });
}
// Each route on its own: the value OpenCode reports for a template, and the written literal before any report.
test('a templated credential-named entry ("X-Db-Password: mutual {env:DB_RIVER}") printed whole publishes no word of it', { timeout: 30_000 }, async () => {
  const output = await published({ 'X-Db-Password': 'mutual {env:DB_RIVER}' }, printed('mutual octopus-river'), { DB_RIVER: 'octopus-river' });
  assert.ok(!output.includes('mutual') && !output.includes('octopus-river'), 'part of the value was published');
});
// Review 28 B: the whole expanded value, whether or not a scheme matched (a token under the floor, no scheme at all).
for (const [header, template, env, value] of [['Authorization', 'Bot {env:R_SHORT}', { R_SHORT: 'tv-0007' }, 'Bot tv-0007'],
  ['X-Db-Password', 'hunter2-{env:R_RIVER}', { R_RIVER: 'octopus-river' }, 'hunter2-octopus-river']] as const) {
  test(`a templated credential-named entry ("${header}: ${template}") printed whole publishes none of it, no scheme counting`, { timeout: 30_000 }, async () => {
    const output = await published({ [header]: template }, printed(`printed: ${value}`), env);
    assert.ok(!output.includes(value.slice(0, 7)), `part of ${value} was published`);
  });
}

test('a literal credential-named entry OpenCode has not reported, printed whole, publishes no word of it', { timeout: 30_000 }, async () => {
  const output = await published({ 'X-Db-Password': 'mutual octopus-river' }, printed('mutual octopus-river'), {}, undefined, false);
  assert.ok(!output.includes('mutual') && !output.includes('octopus-river'), 'part of the value was published');
});

// Cursor's r45: a genuine scheme name is public whatever holds it, even a credential-named variable in a credential-named entry.
for (const [form, value, env] of [['templated', '{env:TOKEN_TYPE}', { TOKEN_TYPE: 'Negotiate' }], ['literal', 'Negotiate', {}]] as const) {
  test(`"X-Search-Token-Type: ${value}" (${form}): the scheme name it holds stays text everywhere`, { timeout: 30_000 }, async () => {
    const output = await published({ 'X-Search-Token-Type': value, Authorization: 'Bearer {env:API_TOKEN}' },
      printed('Negotiate is public; tv0000-api-token-0002 is not'), { ...env, API_TOKEN: 'tv0000-api-token-0002' });
    assert.ok(output.includes('Negotiate is public'), 'the scheme name was masked');
    assert.ok(!output.includes('tv0000-api-token-0002'), 'the token was published');
  });
}

// Codex's review 33 B and Cursor's 37: literal or referenced, in a header or an MCP environment, a scheme name is never learned.
for (const [label, mcp] of [['a literal header "X-Auth-Mode: Negotiate"', { search: { type: 'remote', url: 'https://search.invalid/mcp',
  headers: { 'X-Auth-Mode': 'Negotiate', Authorization: 'Bearer {env:API_TOKEN}' } } }],
  ['a literal MCP environment entry "AUTH_TYPE: negotiate"', { search: { type: 'local', command: ['search-mcp'], environment: { AUTH_TYPE: 'negotiate', API_TOKEN: '{env:API_TOKEN}' } } }],
  // Cursor's review 37: a whole value a variable expands to.
  ['an MCP environment entry "AUTH_MODE: {env:MODE}" with MODE=Negotiate', { search: { type: 'local', command: ['search-mcp'], environment: { AUTH_MODE: '{env:MODE}', API_TOKEN: '{env:API_TOKEN}' } } }]] as const) {
  test(`${label}: the scheme name stays text everywhere`, { timeout: 30_000 }, async () => {
    const output = await published({}, printed('Negotiate and negotiate are public; tv0000-api-token-0004 is not'), { MODE: 'Negotiate', API_TOKEN: 'tv0000-api-token-0004' }, mcp);
    assert.ok(output.includes('Negotiate and negotiate are public'), 'the scheme name was masked');
    assert.ok(!output.includes('tv0000-api-token-0004'), 'the token was published');
  });
}

// Review 29 B: reference syntax OpenCode leaves unexpanded outside a model's baseURL is text, never learned.
for (const [label, mcp] of [
  ['a header "X-Api-Key: ${GITHUB_TOKEN}"', { search: { type: 'remote', url: 'https://search.invalid/mcp', headers: { 'X-Api-Key': '${GITHUB_TOKEN}' } } }],
  ['a header "Authorization: Bearer ${GITHUB_TOKEN}"', { search: { type: 'remote', url: 'https://search.invalid/mcp', headers: { Authorization: 'Bearer ${GITHUB_TOKEN}' } } }],
  ['an MCP environment entry "GITHUB_TOKEN: ${GITHUB_TOKEN}"', { search: { type: 'local', command: ['search-mcp'], environment: { GITHUB_TOKEN: '${GITHUB_TOKEN}' } } }],
] as const) {
  test(`${label}: "echo \${GITHUB_TOKEN}" stays visible`, { timeout: 30_000 }, async () => {
    const output = await published({}, printed('run: echo ${GITHUB_TOKEN}'), {}, mcp);
    assert.ok(output.includes('run: echo ${GITHUB_TOKEN}'), 'the reference syntax was masked');
  });
}

// Codex's review 33 B: a location name is not credential-named for the scheme branches, so it may supply a scheme word.
// Review 33 B of round 40 (item 6): under `Authorization` only a word that is a scheme there, `Bot`; `SharedKey`, at the
// floor, may be a raw token, so the variable rules learn it, before more than one token too, where no literal rule does.
for (const header of ['{env:KEY_PATH} {env:KEY_SECRET}', '{env:KEY_PATH} {env:KEY_SECRET} {env:KEY_REGION}']) {
  for (const [word, shown] of [['Bot', true], ['SharedKey', false]] as const) {
    test(`"Authorization: ${header}" with KEY_PATH=${word}: ${shown ? 'the scheme word stays text' : 'the word is learned'}`, { timeout: 30_000 }, async () => {
      const env = { KEY_PATH: word, KEY_SECRET: 'tv0000-key-secret-0005', KEY_REGION: 'eu' };
      const output = await published({ Authorization: header }, printed(`${word} comes first; tv0000-key-secret-0005 is not public`), env);
      assert.equal(output.includes(`${word} comes first`), shown);
      assert.ok(!output.includes('tv0000-key-secret-0005'), 'the secret was published');
    });
  }
}

// Cursor's review 36: a variable whose own name carries a credential term stays learned in the scheme's place.
test('"Authorization: {env:KEY_ID} {env:KEY_SECRET}": the key id written where a scheme stands stays learned, as does the secret', { timeout: 30_000 }, async () => {
  const env = { KEY_ID: 'tv0000-key-id-0001', KEY_SECRET: 'tv0000-key-secret-0001' };
  const output = await published({ Authorization: '{env:KEY_ID} {env:KEY_SECRET}' }, printed('tv0000-key-id-0001 then tv0000-key-secret-0001'), env);
  assert.ok(!output.includes('tv0000-key-id-0001') && !output.includes('tv0000-key-secret-0001'), 'part of the key was published');
});

// Cursor's review 35: a referenced variable whose value is exactly the scheme word teaches nothing; the token's still does.
for (const header of ['Authorization', 'X-Search-Auth']) {
  test(`"${header}: {env:SEARCH_SCHEME} {env:SEARCH_TOKEN}": the scheme word its variable supplies stays text, the token is protected`, { timeout: 30_000 }, async () => {
    const env = { SEARCH_SCHEME: 'Negotiate', SEARCH_TOKEN: 'tv0000-search-token' };
    const output = await published({ [header]: '{env:SEARCH_SCHEME} {env:SEARCH_TOKEN}' }, printed('Negotiate is the scheme; tv0000-search-token the token'), env);
    assert.ok(output.includes('Negotiate is the scheme'), 'the scheme word was learned');
    assert.ok(!output.includes('tv0000-search-token'), 'the token was published');
  });
}

for (const scheme of ['Api-Token', 'Api-Key', 'ApiKey', 'Token']) {
  test(`X-Auth-Mode: ${scheme} inventory leaves the ordinary word visible`, async () => {
    const sentence = 'Show inventory today.';
    assert.ok((await published({ 'X-Auth-Mode': `${scheme} inventory` }, printed(sentence))).includes(sentence));
  });
}

for (const header of ['Negotiate ${A} ${B}', 'Negotiate\t${A}\t${B}', 'Negotiate ${X:-${A} ${B}}']) {
  test(`Authorization: ${JSON.stringify(header)} leaves unexpanded references visible`, async () => {
    const sentence = `Use ${header} in this example.`;
    const output = await published({ Authorization: header }, printed(sentence));
    assert.ok(output.includes(JSON.stringify(sentence).slice(1, -1)));
  });
}
