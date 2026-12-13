import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { describe } from 'node:test';

import { json, loopback, publish, reported } from './support/credentialMatrixHarness.js';
import { expectedCredentialSources, type TestCredentialSource } from './support/credentialSourceContract.js';
import { credentialMatrixFixture, type CredentialMatrixScenario } from './support/credentialSources.js';

const password = 'test-password-0000/part';
const query = 'test-query-0001/part';
const urls = [
  ['http', '127.1'],
  ['http', '[::1]'],
  ['http', '0x7f.1'],
  ['http', 'localhost.'],
  ['HTTP', 'localhost:80'],
  ['HTTPS', 'localhost.:443'],
] as const;
function urlFor([scheme, host]: typeof urls[number]): string {
  return `${scheme}://test-user:${encodeURIComponent(password)}@${host}/mcp?api_key=${encodeURIComponent(query)}`;
}

describe('WHATWG parser agreement for every native URL source', { concurrency: 4 }, () => {
  const sources = (Object.keys(expectedCredentialSources) as TestCredentialSource[]).filter((source) => {
    const { grammar } = expectedCredentialSources[source];
    return grammar === 'url' || grammar === 'documented-url';
  });
  for (const [index, source] of sources.entries()) {
    const raw = urlFor(urls[index % urls.length]!);
    test(source, async (t) => {
      const parsed = new URL(raw);
      const token = Buffer.from(`test-user:${password}`).toString('base64');
      const probes = [
        `Echo ${decodeURIComponent(parsed.password)} and ${parsed.searchParams.get('api_key')} here.`,
        `Echo ${parsed.password}, ${parsed.search.slice('?api_key='.length)} and ${token} here.`,
      ];
      assert.deepEqual(await publish(t, probes, (home) => {
        const scenario = credentialMatrixFixture(source, {
          key: 'api_key', value: password, submitted: password, json: password, percent: parsed.password, form: 'percent', url: raw,
        }, home);
        assert.ok(scenario, source);
        return scenario;
      }), ['Echo [REDACTED] and [REDACTED] here.', 'Echo [REDACTED], [REDACTED] and [REDACTED] here.']);
    });
  }
});

test('a substituted host leaves a separate unexpanded query reference configured', async (t) => {
  const left = '${MATRIX_UNSET_QUERY}';
  const template = `http://\${MATRIX_LOOPBACK}/mcp?private_token=${left}&api_key=${encodeURIComponent(query)}`;
  const config = { type: 'http', url: template };
  const sent = { ...config, url: template.replace('${MATRIX_LOOPBACK}', '127.1') };
  assert.deepEqual(await publish(t, [`Echo ${left} and ${query} here.`], () => ({
    env: { MATRIX_LOOPBACK: '127.1' },
    projectFiles: { '.mcp.json': { mcpServers: { matrix: config } } },
    servers: [reported(sent)],
  })), [`Echo ${left} and [REDACTED] here.`]);
});

const scalar = 'Signature abc';
for (const [source, setup, written] of [
  ['login store', (): CredentialMatrixScenario => ({
    homeFiles: { '.claude/.credentials.json': json({ claudeAiOauth: { accessToken: scalar } }, scalar, 'Sig\\u006eature abc') },
  }), 'Sig\\u006eature abc'],
  ['proxy password', (): CredentialMatrixScenario => ({
    env: { HTTPS_PROXY: loopback.replace('//', `//test-user:${encodeURIComponent(scalar)}@`) },
  }), 'Signature%20abc'],
  ['key file', (home: string): CredentialMatrixScenario => ({
    env: { OTEL_EXPORTER_OTLP_CLIENT_KEY: join(home, 'fixture.key') }, homeFiles: { 'fixture.key': scalar },
  }), scalar],
  ['inherited variable', (): CredentialMatrixScenario => ({ env: { ANTHROPIC_AUTH_TOKEN: scalar } }), scalar],
  ['declared value', (): CredentialMatrixScenario => ({ options: { extraSecretValues: [scalar] } }), scalar],
] as const) {
  test(`a genuine scheme in a raw scalar keeps its D56 token bounds / ${source}`, async (t) => {
    const probes = ['Show Signature', 'Show Signature a', 'Show Signature ab', `Echo ${scalar} or ${written} here.`,
      `Show ${written.slice(0, -3)}a`];
    assert.deepEqual(await publish(t, probes, setup), [
      probes[0], probes[1], 'Show [REDACTED]', 'Echo [REDACTED] or [REDACTED] here.', probes[4],
    ]);
  });
}

for (const origin of ['inherited', 'settings'] as const) {
  const setup = (value: string): CredentialMatrixScenario => origin === 'inherited'
    ? { env: { HTTPS_PROXY: value } } : { settings: { HTTPS_PROXY: value } };

  test(`an explicit proxy scheme without // keeps its username visible / ${origin}`, async (t) => {
    const value = 'http:inventory@127.1';
    const url = new URL(value);
    assert.deepEqual([url.username, url.password, url.hostname], ['inventory', '', '127.0.0.1']);
    assert.deepEqual(await publish(t, ['Daily inventory.'], () => setup(value)), ['Daily inventory.']);
  });

  test(`a bare proxy address uses the native default scheme / ${origin}`, async (t) => {
    const value = `127.1:9/mcp?api_key=${encodeURIComponent(query)}`;
    const probes = [`Echo ${query} or ${encodeURIComponent(query)} here.`];
    assert.deepEqual(await publish(t, probes, () => setup(value)), ['Echo [REDACTED] or [REDACTED] here.']);
  });
}

const collision = 'Signature%207xy';
for (const source of ['proxy only', 'inherited key then proxy', 'proxy then declared key'] as const) {
  test(`colliding spellings preserve every D56 interpretation / ${source}`, async (t) => {
    assert.deepEqual(await publish(t, ['Memo=Signature', 'Echo Signature 7xy and Signature%207xy here.'], () => ({
      env: {
        HTTPS_PROXY: loopback.replace('//', `//test-user:${collision}@`),
        ...(source === 'inherited key then proxy' ? { ANTHROPIC_AUTH_TOKEN: collision } : {}),
      },
      ...(source === 'proxy then declared key' ? { options: { extraSecretValues: [collision] } } : {}),
    })), [source === 'proxy only' ? 'Memo=Signature' : 'Memo=[REDACTED]', 'Echo [REDACTED] and [REDACTED] here.']);
  });
}

for (const [scheme, genuine] of [
  ['ſignature', false], ['PrivateToKen', false], ['SiGnAtUrE', true], ['PrIvAtEtOkEn', true],
] as const) {
  test(`genuine scheme words use ASCII case folding / ${scheme}`, async (t) => {
    const value = scheme + ' 7xy';
    assert.deepEqual(await publish(t, ['7x is an ordinary label.', `See ${value} in the fixture.`], () => ({
      env: { ANTHROPIC_AUTH_TOKEN: value },
    })), [genuine ? '[REDACTED] is an ordinary label.' : '7x is an ordinary label.', 'See [REDACTED] in the fixture.']);
  });
}

for (const [name, expected] of [
  ['X-Version-ToKen', 'Use configuration.txt here.'], ['X-Version-ToKeN', 'Use [REDACTED] here.'],
] as const) {
  test(`credential names use ASCII case folding / ${name}`, async (t) => {
    assert.deepEqual(await publish(t, ['Use configuration.txt here.'], () => ({
      env: { ANTHROPIC_CUSTOM_HEADERS: `${name}: configuration.txt` },
    })), [expected]);
  });
}

for (const code of [0x85, 0xa0, 0x2028, 0x2003, 0x200b, 0x3000, 0xfeff]) for (const source of ['store', 'proxy', 'settings'] as const) {
  test(`scheme and token share native whitespace rules / ${source} / U+${code.toString(16).toUpperCase().padStart(4, '0')}`, async (t) => {
    const pad = String.fromCodePoint(code);
    const value = 'Signature 7xy';
    const padded = pad + value + pad;
    const probes = ['Memo=Signature', 'Memo=Signature!', `Echo ${padded} here.`, `Echo ${value} here.`];
    const exactIsOpaque = code === 0x85 || code === 0x200b;
    assert.deepEqual(await publish(t, probes, (): CredentialMatrixScenario => {
      if (source === 'store') return { homeFiles: { '.claude/.credentials.json': { claudeAiOauth: { accessToken: padded } } } };
      if (source === 'settings') return { settings: { ANTHROPIC_AUTH_TOKEN: padded } };
      return { env: { HTTPS_PROXY: loopback.replace('//', `//test-user:${encodeURIComponent(padded)}@`) } };
    }), [exactIsOpaque ? 'Memo=[REDACTED]' : probes[0], probes[1], 'Echo [REDACTED] here.', 'Echo [REDACTED] here.']);
  });
}

for (const [scheme, expected] of [['ApiKey', 'See test-value-0000x here.'], ['ApiKey', 'See [REDACTED] here.']] as const) {
  test(`single-token scheme comparison preserves ASCII spelling / ${scheme}`, async (t) => {
    assert.deepEqual(await publish(t, ['See test-value-0000x here.'], () => ({
      env: { ANTHROPIC_CUSTOM_HEADERS: `X-Version: ${scheme} test-value-0000x` },
    })), [expected]);
  });
}
