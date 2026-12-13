import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const R = '[REDACTED]';
const basic = (user: string, password: string) => 'Basic ' + Buffer.from(`${user}:${password}`, 'utf8').toString('base64');

test('a path that Rama rejects as an authority stays visible', async () => {
  const messages = ['The public heading is release-notes.', 'Host proxy.example.'];
  assert.deepEqual(await publishedMessageBatch({}, { HTTP_PROXY: 'http://proxy.example/files/item:release-notes@archive..:9' }, messages), messages);
});

for (const [user, outside] of [['x'.repeat(512), true], ['x'.repeat(511), false], ['é'.repeat(256), true], ['é'.repeat(255) + 'x', false]] as const) {
  test(`Rama's 512-byte scheme scan with a ${Buffer.byteLength(user)}-byte, ${user.length}-character user`, async () => {
    const password = '//test-value-0000';
    const token = basic(user, password);
    const host = 'proxy.example';
    assert.deepEqual(await publishedMessageBatch({}, { HTTP_PROXY: `${user}:${password}@${host}:9` }, [password, token, host]),
      [outside ? R : password, outside ? `Basic ${R}` : token, host]);
  });
}

// Rama 0.3.0-alpha.4's authority, domain and scheme vectors. A literal Basic pair distinguishes this reader.
const ip = '2001:db8:3333:4444:5555:6666:7777:8888';
const hostVectors = {
  valid: ['example.com', 'example.com:80', '_acme-challenge.example.com', '_acme-challenge_.example.com',
    '_acme_challenge_.example.com', 'www.example.com', '*.com', '*.example.com', 'a-b-c.com', 'a-b-c.example.com',
    'a-b-c.example', 'aA1', '.example.com', 'example.com.', '.example.com.', 'rr5---sn-q4fl6n6s.video.com',
    '127.0.0.1', '127.0.0.1:80', '::1', '[::1]:80', ip, `[${ip}]:80`, '.ab', '.-example.com', 'example.com:+80',
    'a'.repeat(63), Array(3).fill('a'.repeat(63)).concat('a'.repeat(61)).join('.')],
  invalid: ['', '.', '..', '-', '*', '.*', '*.', '.*.', '.-', '-.', '.-.', '-.-.', '-.-.-', '.-.-', '.a', '.éx',
    '-example.com', 'foo.*.com', '*example.com', '*foo', 'o*o', 'fo*', 'local!host',
    'thislabeliswaytoolongforbeingeversomethingwewishtocareabout-example.com',
    'example-thislabeliswaytoolongforbeingeversomethingwewishtocareabout.com',
    'こんにちは', 'こんにちは.com', '😀', 'example..com', 'example dot com', 'example.com..', '.ab..',
    Array(4).fill('a'.repeat(63)).join('.'), ':', ':80', '[::1]', `[${ip}`, `${ip}]`, `[${ip}]`,
    'example.com:', 'example.com:-1', 'example.com:999999', 'example:com', '[127.0.0.1]:80', `${ip}:80`,
    '[fe80::1%en0]:80', 'fe80::1%en0'],
} as const;

const proxyVectors = [
  ...hostVectors.valid.map((host) => [`http://fixture:%37%58%71%33@${host}`, true] as const),
  ...hostVectors.invalid.map((host) => [`http://fixture:%37%58%71%33@${host}`, false] as const),
  ['fixture:%37%58%71%33@127.0.0.1:8080', true],
  ['fixture:%37%58%71%33@example.com', false],
  ...['https', '', 'HtTp'].map((scheme) => [`${scheme}://fixture:%37%58%71%33@example.com`, true] as const),
  ...['ws', 'wss', 'socks5', 'socks5h', 'custom', 'longlonglongwaytoolongforsomethingusefulorvaliddontyouthinkmydearreader']
    .map((scheme) => [`${scheme}://fixture:%37%58%71%33@example.com`, false] as const),
] as const;

test('pinned Rama endpoint vectors admit only the literal Basic pairs the managed proxy can send', async (t) => {
  const control = '7Xq3';
  const raw = '%37%58%71%33';
  const token = basic('fixture', raw);
  for (const [value, admitted] of proxyVectors) {
    await t.test(value, async () => {
      assert.deepEqual(await publishedMessageBatch({}, { HTTP_PROXY: value }, [token, raw, control]),
        [admitted ? `Basic ${R}` : token, admitted ? R : raw, control]);
    });
  }
});

test('a Rama literal password keeps its dotenv spelling and interpolated constituent', async (t) => {
  const authored = String.raw`%37\ %58%71%33`;
  const piece = '%38%59%72%34';
  const dotenv = [`HTTP_PROXY="http://fixture:${authored}@proxy.example:9"`, `PIECE=${piece}`,
    'HTTPS_PROXY="http://fixture:prefix-longer-than-the-constituent-${PIECE}-suffix-longer-than-the-constituent@proxy.example:9"'].join('\n');
  const home = await layers(t, { '.codex/.env': dotenv });
  assert.deepEqual(await publishedMessageBatch({}, { HOME: home, CODEX_HOME: join(home, '.codex') }, [
    authored, '%37 %58%71%33', piece, '7 Xq3', '8Yr4', 'proxy.example',
  ]), [R, R, R, '7 Xq3', '8Yr4', 'proxy.example']);
});
