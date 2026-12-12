import assert from 'node:assert/strict';
import test from 'node:test';

import { json, loopback, publish, reported, server } from './support/credentialMatrixHarness.js';

const token = 'test-value-0000';
const longToken = 'test-value-0000x';

for (const encoding of ['+', '%20']) {
  test(`query form separator ${encoding} keeps the public scheme outside D56's token range`, async (t) => {
    const shortToken = 'test0000';
    const query = `Signature${encoding}${shortToken}`;
    const probes = ['Show Signature', `Use ${shortToken} or ${query} here.`];
    assert.deepEqual(await publish(t, probes, () => ({
      env: { HTTPS_PROXY: `${loopback}/?access_token=${query}` },
    })), ['Show Signature', 'Use [REDACTED] or [REDACTED] here.']);
  });
}

test('a URL whose authority is invalid contributes neither password nor query credentials', async (t) => {
  const probes = ['Daily inventory.', `Echo ${token} here.`];
  assert.deepEqual(await publish(t, probes, () => ({
    env: { HTTPS_PROXY: `https://test-user:${token}@example.invalid /?api_key=inventory` },
  })), probes);
});

test('a form query with a malformed escape still projects the valid escapes and plus separators', async (t) => {
  const written = `${token}%+tail%2Fpart`;
  const value = `${token}% tail/part`;
  const probes = [`Echo ${value} or ${written} here.`];
  assert.deepEqual(await publish(t, probes, () => ({
    env: { HTTPS_PROXY: `${loopback}/?api_key=${written}` },
  })), ['Echo [REDACTED] or [REDACTED] here.']);
});

for (const [name, value] of [
  ['X-Key-File', 'configuration.txt'],
  ['X-Project-File', 'configuration.txt'],
  ['X-Auth-Mode', 'a${OUTER:-b${INNER:-cc}}'],
  ['X-Auth-Mode', 'ab${INNER:-cc}'],
] as const) {
  test(`${name}: literal floor and configuration exemption leave ${value} visible`, async (t) => {
    const prose = `Use ${value} here.`;
    assert.deepEqual(await publish(t, [prose], () => ({
      env: { ANTHROPIC_CUSTOM_HEADERS: `${name}: ${value}` },
    })), [prose]);
  });
}

for (const origin of ['trusted', 'reported', 'global'] as const) {
  test(`a proxy password supplied only by ${origin} settings protects the password and Basic token`, async (t) => {
    const spelling = 'test-value-0000%2Fpart';
    const password = 'test-value-0000/part';
    const written = 'test-value-0000\\u00252Fpart';
    const url = loopback.replace('//', `//test-user:${spelling}@`);
    const basic = Buffer.from(`test-user:${password}`).toString('base64');
    const settings = { HTTPS_PROXY: url };
    const prose = `Echo ${password}, ${spelling}, and ${basic} here.`;
    const path = origin === 'global' ? '.claude/.claude.json' : '.claude/settings.json';
    const homeFiles = { [path]: json({ env: settings }, spelling, written) };
    assert.deepEqual(await publish(t, origin === 'reported' ? [prose] : [prose, `Echo ${written} here.`], () => ({
      ...(origin === 'reported' ? { settings } : { homeFiles, skipSettingsReport: true }),
    })), ['Echo [REDACTED], [REDACTED], and [REDACTED] here.', ...(origin === 'reported' ? [] : ['Echo [REDACTED] here.'])]);
  });
}

test('a scheme token assembled from a category variable into a category env entry is independent', async (t) => {
  const value = `Token ${longToken}`;
  const probes = [`Use ${longToken} here.`, 'Show Token budget.'];
  const config = { type: 'stdio', command: '/usr/bin/true', env: { RELEASE_VERSION: '${MATRIX_BUILD_VERSION}' } };
  assert.deepEqual(await publish(t, probes, () => ({
    env: { MATRIX_BUILD_VERSION: value },
    options: { mcpServers: { matrix: config } },
  })), ['Use [REDACTED] here.', probes[1]]);
});

test('an independent token inside a default with its scheme projects to its own JSON spelling', async (t) => {
  const value = 'test-value-0000/part';
  const spelling = 'test-value-0000\\u002fpart';
  const template = '${MATRIX_UNSET:-Signature ' + value + '}';
  const definition = server('Authorization', template);
  const sent = server('Authorization', 'Signature ' + value);
  const probes = [`Read ${value} or ${spelling} here.`, 'Show Signature'];
  assert.deepEqual(await publish(t, probes, () => ({
    projectFiles: { '.mcp.json': json({ mcpServers: { matrix: definition } }, value, spelling) },
    servers: [reported(sent)],
  })), ['Read [REDACTED] or [REDACTED] here.', 'Show Signature']);
});

test('a malformed query spelling retains the decoded token range after a genuine scheme', async (t) => {
  const query = 'Signature+test%+a%2Fb';
  const probes = ['Show Signature+te', 'Echo test% a/b or test%+a%2Fb here.'];
  assert.deepEqual(await publish(t, probes, () => ({
    env: { HTTPS_PROXY: `${loopback}/?access_token=${query}` },
  })), [probes[0], 'Echo [REDACTED] or [REDACTED] here.']);
});

test('a credential substituted from a default in a command argument retains its JSON spelling', async (t) => {
  const value = 'test-value-0000/part';
  const spelling = 'test-value-0000\\u002fpart';
  const config = { type: 'stdio', command: '/usr/bin/true', args: ['--key=${MATRIX_API_KEY:-' + value + '}'] };
  assert.deepEqual(await publish(t, [`Read ${value} or ${spelling} here.`], () => ({
    projectFiles: { '.mcp.json': json({ mcpServers: { matrix: config } }, value, spelling) },
  })), ['Read [REDACTED] or [REDACTED] here.']);
});
