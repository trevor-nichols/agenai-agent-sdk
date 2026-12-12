import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene } from './support/configurationScene.js';
import { credentialToolEchoes, readCredentialToolEchoes } from './support/credentialToolEcho.js';
import { createOpenCodeHarness } from './support/harness.js';

const basic = (user: string, password: string) => Buffer.from(`${user}:${password}`).toString('base64');
const proxy = (user: string, password: string, protocol = 'http:') =>
  `${protocol}//${encodeURIComponent(user)}:${encodeURIComponent(password)}@proxy.example:3128`;

async function check(env: Readonly<Record<string, string>>, expected: readonly [input: string, output: string][]) {
  const scene = openCodeConfigurationScene({ written: {}, env });
  try {
    const harness = await createOpenCodeHarness({ events: [credentialToolEchoes(expected.map(([input]) => [input]))] }, {
      driverConfiguration: { credentials: 'harness-login', env: scene.env },
    });
    try {
      const output = await readCredentialToolEchoes(harness, scene.project);
      assert.deepEqual(output, expected.map(([, text]) => text));
      for (const [input, text] of expected) if (input !== text) assert.ok(!output.includes(input));
    } finally {
      await harness.dispose();
    }
  } finally {
    scene.dispose();
  }
}

test('a fresh tool rejects cross-paired proxy Basic spellings and masks the decoded pairs at their D56 cuts', async () => {
  const user = 'fixture client+1';
  const password = 'test+/ value=';
  const otherUser = 'fixture WebSocket café';
  const otherPassword = 'test-value-0000-+/=%& other café';
  const primary = 'Zml4dHVyZSBjbGllbnQrMTp0ZXN0Ky8gdmFsdWU9';
  const other = basic(otherUser, otherPassword);
  const half = Math.ceil(primary.length / 2);
  const samePasswordWrongPartner = basic('fixture wrong partner', password);
  const control = basic(user, otherPassword);
  const asWritten = basic(encodeURIComponent(otherUser), encodeURIComponent(otherPassword));
  await check({ http_proxy: proxy(user, password), HTTP_PROXY: proxy('fixture wrong partner', password),
    WS_PROXY: 'http://proxy.example:3128', WSS_PROXY: proxy(otherUser, otherPassword, 'https:') }, [
    ['Basic ' + primary, 'Basic [REDACTED]'],
    ['Basic ' + other, 'Basic [REDACTED]'],
    ['Basic ' + primary.slice(0, half - 1), 'Basic ' + primary.slice(0, half - 1)],
    ['Basic ' + primary.slice(0, half), 'Basic [REDACTED]'],
    [other.slice(3) + ' next line', '[REDACTED] next line'],
    ...[samePasswordWrongPartner, control, asWritten].map((token): [string, string] => ['Basic ' + token, 'Basic ' + token]),
  ]);
});

test('proxy Basic handles an empty username while missing passwords and userinfo stay ordinary', async () => {
  const password = 'test-value-0000-proxy-empty-user';
  const usernameOnly = 'fixture username with no password';
  const ordinary = basic(usernameOnly, '');
  await check({ WS_PROXY: proxy('', password), WSS_PROXY: `http://${encodeURIComponent(usernameOnly)}@proxy.example:3128`,
    HTTPS_PROXY: 'http://proxy.example:3128' }, [
    ['Basic ' + basic('', password), 'Basic [REDACTED]'],
    ['Basic ' + ordinary, 'Basic ' + ordinary],
    ['http://proxy.example:3128', 'http://proxy.example:3128'],
  ]);
});

test('Bun HTTP accepts a scheme-relative userinfo pair and Node uses HTTP for a SOCKS URL on its WebSocket branch', async () => {
  const relative = 'test-value-0000-relative-proxy';
  const bare = 'test-value-0000-bare-authority';
  const socks = 'test-value-0000-known-node-socks-proxy';
  const unused = 'test-value-0000-unused-socks-proxy';
  const env = { HTTP_PROXY: proxy('fixture', relative, ''), HTTPS_PROXY: `fixture:${bare}@proxy.example:3128`,
    WS_PROXY: 'http://proxy.example:3128', WSS_PROXY: proxy('fixture', socks, 'socks5:'), ALL_PROXY: proxy('fixture', unused, 'socks5:') };
  await check(env, [
    ['Basic ' + basic('fixture', relative), 'Basic [REDACTED]'],
    [relative, '[REDACTED]'],
    ['Basic ' + basic('fixture', socks), 'Basic [REDACTED]'],
    ['Basic ' + basic('fixture', bare), 'Basic ' + basic('fixture', bare)],
    ['Basic ' + basic('fixture', unused), 'Basic ' + basic('fixture', unused)],
    [unused, '[REDACTED]'],
  ]);
});

test('a wildcard bypass leaves the derived proxy Basic text visible while the stored password stays masked', async () => {
  const password = 'test-value-0000-proxy-always-bypassed';
  const token = 'Basic ' + basic('fixture', password);
  await check({ HTTPS_PROXY: proxy('fixture', password), NO_PROXY: '*' }, [[token, token], [password, '[REDACTED]']]);
});

test('Bun proxy encoding preserves a domain login and percent-decoded bytes that are outside UTF-8', async () => {
  const password = 'test-value-0000-domain+/=';
  const binary = 'test-value-0000-binary-';
  const domain = 'fixture\\domain-user';
  const bytes = Buffer.concat([Buffer.from('fixture:' + binary), Buffer.from([0xff])]).toString('base64');
  await check({ HTTP_PROXY: `http://${domain}:${encodeURIComponent(password)}@proxy.example:3128`,
    WSS_PROXY: `http://fixture:${binary}%FF@proxy.example:3128` }, [
    ['Basic ' + basic(domain, password), 'Basic [REDACTED]'],
    [password, '[REDACTED]'],
    ['Basic ' + bytes, 'Basic [REDACTED]'],
    ['Basic ' + basic('fixture', binary + '%FF'), 'Basic ' + basic('fixture', binary + '%FF')],
  ]);
});

test('Bun Basic uses the inherited password floor before encoding the original bytes', async () => {
  const boundary = 'test42%FF';
  const encoded = 'Basic ' + Buffer.from('fixture:test42\xff', 'latin1').toString('base64');
  const below = 'Basic ' + basic('fixture', 'tiny42');
  await check({ WSS_PROXY: `http://fixture:${boundary}@proxy.example:3128`, WS_PROXY: proxy('fixture', 'tiny42') }, [
    [boundary, '[REDACTED]'], [encoded, 'Basic [REDACTED]'], [below, below], ['tiny42', 'tiny42'],
  ]);
});

test('selected ALL_PROXY and WebSocket-specific pairs follow native precedence', async () => {
  const selected = 'test-value-0000-all-proxy';
  const ws = 'test-value-0000-ws-priority';
  const lower = 'test-value-0000-ws-lower-priority';
  const fallback = 'test-value-0000-http-fallback';
  const auth = (password: string) => `Basic ${basic('fixture', password)}`;
  await check({ ALL_PROXY: proxy('fixture', selected), WS_PROXY: proxy('fixture', ws), ws_proxy: proxy('fixture', lower),
    HTTP_PROXY: proxy('fixture', fallback), NO_PROXY: '', no_proxy: '*' }, [
    [auth(selected), 'Basic [REDACTED]'], [auth(ws), 'Basic [REDACTED]'], [auth(lower), auth(lower)], [auth(fallback), auth(fallback)],
  ]);
});

test('a selected SOCKS URL contributes the Node pair while Bun only supplies the HTTP byte pair', async () => {
  const node = 'test-value-0000-node+/ socks';
  const bun = 'test-value-0000-bun-http';
  const rejected = 'test-value-0000-bun-socks';
  const bytes = (password: string) => 'Basic ' + Buffer.from(`fixture:${password}\xff`, 'latin1').toString('base64');
  const nodeSpelling = 'Basic ' + basic('fixture', node);
  await check({ ALL_PROXY: proxy('fixture', node, 'socks5:'), WSS_PROXY: `socks5://fixture:${rejected}%FF@proxy.example:3128`,
    HTTPS_PROXY: `http://fixture:${bun}%FF@proxy.example:3128` }, [
    [nodeSpelling, 'Basic [REDACTED]'], [bytes(rejected), bytes(rejected)], [bytes(bun), 'Basic [REDACTED]'],
  ]);
});
