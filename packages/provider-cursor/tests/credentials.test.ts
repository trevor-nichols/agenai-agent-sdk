// ------------------------------------------------------------------------------------------------
//                credentials.test.ts - Guard every documented credential route at the public ports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import type { CursorProviderOptions } from '../src/node/index.js';
import { definition, fakeKey, open, sessionInput } from './support.js';
import { fixture, ordinary, injected, headers, publicText, parity } from './support/credentialTranscript.js';

test('authorization schemes guard the bare MCP token while literal unrelated headers stay ordinary', async () => {
  const twin = 'Q'.repeat(injected.length);
  for (const scheme of ['Bearer', 'bAsIc', 'Token']) {
    const supplied = { mcpServers: headers(scheme, injected) };
    const privateResult = parity(await publicText(injected, supplied), '[REDACTED]');
    const ordinaryResult = parity(await publicText(twin, supplied), twin);
    assert(!privateResult.published.includes(injected));
    assert.match(privateResult.published, /before \[REDACTED\] after public-fixture-value/u);
    assert.deepEqual(privateResult, ordinaryResult);
    assert.deepEqual(privateResult.native.create[0]?.mcpServers, supplied.mcpServers);
  }
  const literal = { mcpServers: { docs: { url: 'https://example.invalid/mcp', headers: { authorization: injected } } } };
  assert.match((await publicText(injected, literal)).assistant, /\[REDACTED\]/u);
});

test('inline MCP header names distinguish ordinary config and credentials without guessing substitutions', async (t) => {
  const cases = [
    ['X-Example-Features', '1', false], ['X-Example-Features', 'on', false],
    ['X-Bypass-Cache', '1', false], ['X-Compass-Mode', 'on', false], ['X-Credit-Tier', 'gold', false],
    ['anthropic-version', '2023-06-01', false], ['api-version', 'v2', false], ['x-datadog-trace-id', '1234567', false],
    ['x-custom-region', 'us-west-2', false], ['X-Organization-Slug', 'workspace-development', false],
    ['x-audit-request-id', 'ordinary-request-identity', false],
    ['x-organization-key', 'K7-12345', true], ['x-project-token', 'T8-12345', true], ['x-account-secret', 'S9-12345', true],
    ['x-region-auth', 'A2-12345', true], ['api-version-password', 'P3-12345', true],
    ['x-datadog-trace-signature', 'S4-12345', true], ['x-request-id-credential', 'C5-12345', true],
    ['X-Project-Passphrase', 'P6-12345', true], ['x-project-pwd', 'P7-12345', true],
    ['X-Project-Cred', 'C8-12345', true], ['X-Account-Cookie', 'C9-12345', true],
    ['x-project-jwt', 'J2-12345', true], ['x-account-bearer', 'B3-12345', true], ['x-region-dsn', 'D4-12345', true],
    ['X-Project-Token', 'T8-1234', false], ['X-Project-Token', '  T8-1234  ', true],
  ] as const;
  let covered = 0;
  for (const [name, value, guarded] of cases) {
    const mcpServers = { relay: { url: 'https://example.invalid/mcp', headers: { [name]: value } } };
    const output = await publicText(value, { mcpServers });
    const expected = `before ${guarded ? '[REDACTED]' : value} after ${ordinary}`;
    assert.equal(output.assistant, expected + '\n', name);
    assert.equal(output.shell, expected + '\n', name);
    assert.equal(output.failure, expected, name);
    assert(output.display.includes(expected + '\n'), name);
    assert.deepEqual(output.native.create[0]?.mcpServers, mcpServers, name);
    covered++;
  }

  const variable = 'MS010_FIXTURE_INLINE_MCP_SUBSTITUTION';
  const previous = process.env[variable];
  t.after(() => {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  });
  process.env[variable] = injected;
  const reference = '${env:' + variable + '}';
  const mcpServers = {
    relay: { url: 'https://example.invalid/mcp', headers: { 'X-Unknown-Header': reference, 'X-Project-Credential': reference } },
    stdio: { command: 'node', env: { API_KEY: reference } },
  };
  const output = await publicText(injected, { mcpServers });
  assert.equal(output.assistant, `before ${injected} after ${ordinary}\n`);
  assert.deepEqual(output.native.create[0]?.mcpServers, mcpServers);
  assert.equal(covered, 27);
});

test('credential sources ignore blanks and protect whole exact and trimmed values', async (t) => {
  const prior = process.env.CURSOR_API_KEY;
  t.after(() => {
    if (prior === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = prior;
  });
  const option = (apiKey: string) => ({ credentials: { apiKey } });
  const stored = { credentials: 'harness-login' } as const;
  const header = (value: string) => ({ mcpServers: { relay: { url: 'https://mcp.example.invalid', headers: { 'X-Project-Token': value } } } });
  const oauth = (value: string) => ({ mcpServers: { relay: { url: 'https://mcp.example.invalid',
    auth: { CLIENT_ID: 'cursor-fixture-client', CLIENT_SECRET: value } } } });
  const stdio = (value: string) => ({ mcpServers: { relay: { command: 'fixture', env: { AUTH_HEADER: value } } } });
  const environment = async (text: string, value: string, options: CursorProviderOptions) => {
    process.env.CURSOR_API_KEY = value;
    try { return await publicText(text, options); }
    finally { delete process.env.CURSOR_API_KEY; }
  };
  const assertText = (output: Awaited<ReturnType<typeof publicText>>, text: string) => {
    const line = `before ${text} after ${ordinary}`;
    assert.equal(output.assistant, line + '\n');
    assert.equal(output.shell, line + '\n');
    assert.equal(output.failure, line);
    assert(output.display.includes(line + '\n'));
  };
  delete process.env.CURSOR_API_KEY;
  let cases = 0;
  for (const value of ['', ' ', ' \t \n ', '\u00A0']) {
    const text = `Literal${value}white space`;
    for (const options of [option(value), header(value), oauth(value), stdio(value), { extraSecretValues: [value] }]) {
      assertText(await publicText(text, options), text);
      cases++;
    }
    assertText(await environment(text, value, stored), text);
    assertText(await environment(text, value, option(fakeKey)), text);
    assertText(await publicText(text, stored, value), text);
    cases += 3;
  }
  const wireKey = ` \t${injected} \n`;
  const text = `left=${wireKey}|right=${injected}`;
  for (const output of [
    await publicText(text, option(wireKey)),
    await environment(text, wireKey, stored),
    await environment(text, wireKey, option(fakeKey)),
    await publicText(text, header(wireKey)),
    await publicText(text, stored, wireKey),
    await publicText(text, oauth(wireKey)),
    await publicText(text, { extraSecretValues: [wireKey] }),
  ]) {
    assertText(output, 'left=[REDACTED]|right=[REDACTED]');
    cases++;
  }
  assert.equal(cases, 39);
});

test('an explicit API key still guards the inherited Cursor environment key and refuses route drift', async (t) => {
  const previous = process.env.CURSOR_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = previous;
  });
  process.env.CURSOR_API_KEY = injected;
  const twin = 'Q'.repeat(injected.length);
  const guarded = parity(await publicText(injected), '[REDACTED]');
  assert(!guarded.published.includes(injected));
  assert.equal(guarded.native.create[0]?.apiKey, fakeKey);
  assert.deepEqual(guarded, parity(await publicText(twin), twin));

  const sdk = createScriptedCursorSdk(fixture);
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    process.env.CURSOR_API_KEY = twin;
    assert.equal((await instance.authenticationState!.read()).status, 'unknown');
    assert.equal((await registry.checkReadiness(definition.instanceId)).status, 'unavailable');
    await assert.rejects(async () => instance.adapter.createSession(sessionInput), /route changed/u);
    assert.deepEqual(sdk.calls.create, []);
  } finally { await registry.dispose(); }
});

test('scheme credentials in every alternate MCP header and stdio environment value stay private', async () => {
  const markers: NonNullable<CursorProviderOptions['mcpServers']>[] = [
    { relay: { url: 'https://example.invalid', headers: { 'Proxy-Authorization': `Basic ${injected}` } } },
    { relay: { url: 'https://example.invalid', headers: { 'X-Authorization': `Bearer ${injected}` } } },
    { relay: { url: 'https://example.invalid', headers: { 'X-Api-Key': `Basic ${injected}` } } },
    { relay: { command: 'mcp-remote', env: { AUTH_HEADER: `Bearer ${injected}`, LOG_LEVEL: ordinary } } },
  ];
  for (const mcpServers of markers) {
    const twin = 'Q'.repeat(injected.length);
    const secret = await publicText(injected, { mcpServers });
    const control = await publicText(twin, { mcpServers });
    assert(!JSON.stringify([secret.display, secret.assistant, secret.shell, secret.failure]).includes(injected));
    assert.deepEqual(parity(secret, '[REDACTED]'), parity(control, twin));
    assert.deepEqual(secret.native.create[0]?.mcpServers, mcpServers);
  }
});

test('a scheme-like ordinary phrase stays visible in public tool and assistant text', async () => {
  const mcpServers = { relay: { command: 'mcp-remote', env: { LABEL: 'Token budget' } } };
  const marked = await publicText('budget', { mcpServers });
  const baseline = await publicText('budget', {});
  assert.equal(parity(marked, 'unused-marker').published, parity(baseline, 'unused-marker').published);
  assert.match(marked.assistant, /budget/u);
  assert.deepEqual(marked.native.create[0]?.mcpServers, mcpServers);
});
