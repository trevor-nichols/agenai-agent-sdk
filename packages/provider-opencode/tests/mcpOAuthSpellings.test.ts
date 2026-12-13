import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeProjectReport } from './support/configurationScene.js';
import { credentialToolEchoes, readCredentialToolEchoes } from './support/credentialToolEcho.js';
import { createOpenCodeHarness } from './support/harness.js';
import { formValue, savedMcpAccount } from './support/oauthSpellings.js';

const MASKED = '[REDACTED]';
const basic = (id: string, secret: string) => Buffer.from(`${id}:${secret}`, 'latin1').toString('base64');
const secretA = 'test-value-0000-az+/=%& café';
const secretB = 'test-value-0000-by+/=%& été';
const idA = 'fixture à+1';
const idB = 'fixture bé+2';
const tokenRequests = (id: string, secret: string) => [`Basic ${basic(id, secret)}`, `client_secret=${formValue(secret)}`];
const maskedRequests = [`Basic ${MASKED}`, `client_secret=${MASKED}`];

async function assertRequests(scene: ReturnType<typeof openCodeConfigurationScene>, input: readonly string[], expected: readonly string[]) {
  try {
    assert.ok(Array.isArray(scene.report));
    const harness = await createOpenCodeHarness({ version: '2.4.3', config: scene.report, events: [credentialToolEchoes(input.map((line) => [line]))] }, {
      driverConfiguration: { credentials: 'harness-login', env: scene.env },
    });
    try {
      assert.deepEqual(await readCredentialToolEchoes(harness, scene.project), expected);
    } finally {
      await harness.dispose();
    }
  } finally {
    scene.dispose();
  }
}

const remote = (oauth: Readonly<Record<string, unknown>>) => ({ type: 'remote', url: 'https://mcp.example.test', oauth });

test('fresh MCP authorization encodes literal OpenCode markers received from environment and files', async () => {
  const envID = 'fixture-{env:INNER_ID}';
  const envSecret = 'test-value-0000-+/=&{env:INNER_SECRET}';
  const fileID = 'fixture-{file:inner-id}';
  const fileSecret = 'test-value-0000-+/=&{file:inner-secret}';
  const unresolved = '{file:unread-secret}';
  const config = (fromEnv: Record<string, string>, fromFile: Record<string, string>) => ({ mcp: { servers: {
    fromEnv: remote(fromEnv), fromFile: remote(fromFile), unresolved: remote({ client_id: 'fixture-unresolved', client_secret: unresolved }),
  } } });
  const written = config({ client_id: '{env:OAUTH_ID}', client_secret: '{env:OAUTH_SECRET}' },
    { client_id: '{file:fixture-id}', client_secret: '{file:fixture-secret}' });
  const report = config({ client_id: envID, client_secret: envSecret }, { client_id: fileID, client_secret: fileSecret });
  const control = tokenRequests('fixture-unresolved', unresolved);
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(report),
    env: { OAUTH_ID: envID, OAUTH_SECRET: envSecret, OPENCODE_CONFIG_CONTENT: '{}' },
    files: { 'proj/fixture-id': fileID, 'proj/fixture-secret': fileSecret } });
  await assertRequests(scene, [...tokenRequests(envID, envSecret), ...tokenRequests(fileID, fileSecret), ...control],
    [...maskedRequests, ...maskedRequests, ...control]);
});

test('the canonical report retains the origin of an evaluated legacy MCP secret', async () => {
  const id = 'fixture-legacy';
  const secret = 'Bearer ${LITERAL_LEGACY_VALUE}';
  const written = { mcp: { legacy: remote({ clientId: id, clientSecret: '{env:LEGACY_INPUT}', callbackPort: 1234, redirectUri: 'http://localhost:1234/cb' }) } };
  const report = { mcp: { servers: { legacy: remote({ client_id: id, client_secret: secret, callback_port: 1234, redirect_uri: 'http://localhost:1234/cb' }) } } };
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(report),
    env: { LEGACY_INPUT: secret, OPENCODE_CONFIG_CONTENT: '{}' } });
  await assertRequests(scene, tokenRequests(id, secret), maskedRequests);
});

test('an unreported service configuration learns mixed legacy names and respects camelCase precedence', async () => {
  const wrongID = 'fixture-unused-snake-id';
  const wrongSecret = 'test-value-0000-unused-snake-secret+/=';
  const written = { mcp: {
    mixed: remote({ clientId: idA, client_secret: secretA }),
    precedence: remote({ client_id: wrongID, clientId: idB, clientSecret: secretB, client_secret: wrongSecret }),
  } };
  const service = { hostname: '127.0.0.1', port: 49374, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(written) } };
  const scene = openCodeConfigurationScene({ written: {}, report: openCodeProjectReport({}), env: { OPENCODE_CONFIG_CONTENT: '{}' },
    files: { 'home/.config/opencode/service.json': JSON.stringify(service) } });
  const controls = tokenRequests(wrongID, wrongSecret);
  await assertRequests(scene, [...tokenRequests(idA, secretA), ...tokenRequests(idB, secretB), ...controls],
    [...maskedRequests, ...maskedRequests, ...controls]);
});

/** Expected text at the final cut and in a fresh result starting inside the derived spelling. */
function probes(values: readonly [key: string, value: string, masked: boolean][]) {
  const tests = values.flatMap(([key, value, masked]) => {
    const line = key + value;
    if (!masked) return [{ input: [line], expected: line }];
    const half = Math.ceil(value.length / 2);
    return [
      { input: [key + value.slice(0, half - 1), value.slice(half - 1)], expected: key + MASKED },
      { input: [key + value.slice(0, half - 1)], expected: key + value.slice(0, half - 1) },
      { input: [key + value.slice(0, half)], expected: key + MASKED },
      { input: [value.slice(3) + ' next line'], expected: MASKED + ' next line' },
    ];
  });
  return { input: tests.map(({ input }) => input), expected: tests.map(({ expected }) => expected) };
}

test('saved MCP token requests mask the paired Latin-1 Basic and form spellings with fresh output cuts', async () => {
  const refreshA = 'test-value-0000-a+/=%& prêt refresh-left';
  const refreshB = 'test-value-0000-b+/=%& à refresh-right';
  const emptyID = 'test-value-0000-e+/= stored empty partner';
  const missingID = 'test-value-0000-missing+/=';
  const wide = 'test-value-0000-w+/=漢 wide';
  const account = (name: string, client: Record<string, string>, refresh?: string) =>
    savedMcpAccount(name, { serverUrl: `https://mcp.example.test/${name}`, tokenType: 'Bearer', client }, refresh);
  const savedCredentials = [
    account('left', { client_id: idA, client_secret: secretA }, refreshA),
    account('right', { client_id: idB, client_secret: secretB }, refreshB),
    account('empty-id', { client_id: '', client_secret: emptyID }),
    account('missing-id', { client_secret: missingID }),
    account('wide', { client_id: 'fixture-wide', client_secret: wide }),
  ];
  const { input, expected } = probes([
    ['Basic ', basic(idA, secretA), true], ['Basic ', basic(idB, secretB), true],
    ['client_secret=', formValue(secretA), true], ['client_secret=', formValue(secretB), true],
    ['refresh_token=', formValue(refreshA), true], ['refresh_token=', formValue(refreshB), true],
    ['Basic ', basic(idA, secretB), false], ['Basic ', basic(idB, secretA), false],
    ['Basic ', basic('', emptyID), true], ['Basic ', basic('undefined', missingID), false],
    ['client_secret=', formValue(emptyID), true], ['client_secret=', formValue(missingID), false],
    ['Basic ', basic('fixture-wide', wide), false], ['client_secret=', formValue(wide), true],
    ['', 'ordinary text beside the token request', false],
  ]);
  const harness = await createOpenCodeHarness({ savedCredentials, events: [credentialToolEchoes(input)] });
  try {
    const output = await readCredentialToolEchoes(harness);
    assert.deepEqual(output, expected);
    for (const value of [basic(idA, secretA), formValue(secretA), formValue(refreshA)]) assert.ok(!output.join('\n').includes(value));
  } finally {
    await harness.dispose();
  }
});

test('configured MCP token requests use each server’s own client for both OAuth configuration spellings', async () => {
  const server = (oauth: Readonly<Record<string, string>>) => ({ type: 'remote', url: 'https://mcp.example.test', oauth });
  const referenceID = 'fixture-expression';
  const referenceSecret = 'Bearer ${MISSING_CLIENT_SECRET}';
  const suppliedID = 'fixture-environment';
  const suppliedSecret = 'Bearer ${LITERAL_ENVIRONMENT_VALUE}';
  for (const legacy of [false, true]) {
    const oauth = (id: string, secret: string): Readonly<Record<string, string>> =>
      legacy ? { clientId: id, clientSecret: secret } : { client_id: id, client_secret: secret };
    const routes = { [legacy ? 'servers' : 'left']: server(oauth(idA, secretA)), right: server(oauth(idB, secretB)),
      empty: server(oauth('', 'test-value-0000-empty+/=')),
      reference: server(oauth(referenceID, referenceSecret)),
      supplied: server(oauth(suppliedID, '{env:MCP_INPUT}')),
      missing: server(legacy ? { clientSecret: 'test-value-0000-missing+/=' } : { client_secret: 'test-value-0000-missing+/=' }) };
    const config = (servers: typeof routes) => ({ mcp: legacy ? servers : { servers } });
    const resolved = config({ ...routes, supplied: server(oauth(suppliedID, suppliedSecret)) });
    const scene = openCodeConfigurationScene({ written: config(routes), report: openCodeProjectReport(resolved),
      env: { OPENCODE_CONFIG_CONTENT: '{}', MCP_INPUT: suppliedSecret } });
    const { input, expected } = probes([
      ['Basic ', basic(idA, secretA), true], ['Basic ', basic(idB, secretB), true],
      ['client_secret=', formValue(secretA), true], ['client_secret=', formValue(secretB), true],
      ['Basic ', basic(idA, secretB), false], ['Basic ', basic(idB, secretA), false],
      ['Basic ', basic('', 'test-value-0000-empty+/='), false], ['Basic ', basic('undefined', 'test-value-0000-missing+/='), false],
      ['client_secret=', formValue('test-value-0000-empty+/='), false], ['client_secret=', formValue('test-value-0000-missing+/='), false],
      ['client secret ', referenceSecret, false], ['Basic ', basic(referenceID, referenceSecret), false],
      ['client_secret=', formValue(referenceSecret), false],
      ['Basic ', basic(suppliedID, suppliedSecret), true],
      ['', 'ordinary text beside the token request', false],
    ]);
    input.push([`client_secret=${formValue(suppliedSecret)}`]);
    expected.push(`client_secret=${MASKED}`);
    try {
      assert.ok(Array.isArray(scene.report));
      const harness = await createOpenCodeHarness({ config: scene.report, events: [credentialToolEchoes(input)] }, {
        driverConfiguration: { credentials: 'harness-login', env: scene.env },
      });
      try {
        const output = await readCredentialToolEchoes(harness, scene.project);
        assert.deepEqual(output, expected);
        for (const value of [basic(idA, secretA), formValue(secretA)]) assert.ok(!output.join('\n').includes(value));
      } finally {
        await harness.dispose();
      }
    } finally {
      scene.dispose();
    }
  }
});
