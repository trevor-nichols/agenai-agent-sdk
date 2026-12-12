import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import { describe } from 'node:test';

import { credentialCaseTest } from './support/credentialCaseLog.js';
import type { D56Claim } from './support/d56Oracle.js';
import { googleSubject, registerGoogleCredentialControls } from './support/credentialRuleGoogleControls.js';
import { verify } from './support/credentialRulePublication.js';

const test = credentialCaseTest('G-O1');

describe('frozen consumer parsing controls', { concurrency: 4 }, () => {
  const echo = (value: string) => 'Show <' + value + '> today.';
  for (const [name, mark] of [['LS', '\u2028'], ['PS', '\u2029'], ['CR', '\r']] as const) {
    test(`consumer parity / Smithy and npm line parsing / ${name}`, async () => {
      const aws = 'test-value-0000' + mark + 'aws';
      const npmPrefix = 'test-value-0000-npm';
      const npm = npmPrefix + mark + 'suffix';
      const claims: D56Claim[] = [{ text: aws }];
      if (name === 'CR') claims.push({ text: npmPrefix });
      await verify({ effective: {}, files: {
        'home/.aws/credentials': '[profile' + mark + 'example]\naws_session_token=' + aws + '\n',
        'home/.npmrc': '//localhost/:_authToken=' + npm + '\n',
      } }, [echo(aws), echo(npm), echo(npmPrefix)], claims);
    });
  }

  test('consumer parity / npm single quotes retain escapes and double quotes decode JSON', async () => {
    const literal = 'test-value-0000-ini\\n';
    const json = 'test-value-0000-json\nopaque';
    const spelling = 'test-value-0000-json\\nopaque';
    await verify({ effective: {}, files: { 'home/.npmrc':
      "//localhost/:_authToken='" + literal + "'\notp=" + JSON.stringify(json) + '\n' } },
    [echo(literal), echo('test-value-0000-ini\n'), echo(json), echo(spelling)], [
      { text: literal }, { text: json }, { text: spelling },
    ]);
  });

  test('consumer parity / AWS web identity uses ASCII while Google text allows UTF-8 replacement', async () => {
    const aws = 'test-value-0000-aws';
    const google = 'test-value-0000-google';
    const fixture = googleSubject('');
    const bytes = (value: string) => Buffer.concat([Buffer.from(value), Buffer.from([0xe1])]);
    await verify({ ...fixture, env: { ...fixture.env, AWS_WEB_IDENTITY_TOKEN_FILE: 'web-identity.txt' },
      projectBytes: { 'web-identity.txt': bytes(aws), 'subject.txt': bytes(google) } },
    [echo(aws + 'a'), echo(aws + '\uFFFD'), echo(google + '\uFFFD'), echo(google + 'a')], [
      { text: aws + 'a' }, { text: google + '\uFFFD' },
    ]);
  });

  test('consumer parity / AWS container token reader rejects CRLF', async () => {
    const text = 'test-value-0000-container\r\n';
    await verify({ effective: {}, files: { 'proj/container.txt': text },
      env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:1/credential', AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: 'container.txt' } },
    [echo(text), echo(text.slice(0, -2))], []);
  });

  for (const [name, format, field, accepted] of [
    ['empty selector', { type: 'json', subject_token_field_name: '' }, '', false],
    ['missing selector', { type: 'json' }, 'undefined', false],
    ['space selector', { type: 'json', subject_token_field_name: ' ' }, ' ', true],
    ['unknown format', { type: 'other' }, 'subject', false],
  ] as const) {
    test(`consumer parity / Google subject file / ${name}`, async () => {
      const token = 'test-value-0000-google';
      const json = JSON.stringify({ [field]: token });
      await verify(googleSubject(json, format), [echo(token), echo(json)], accepted ? [{ text: token }] : []);
    });
  }

  test('consumer parity / OTLP malformed escapes keep the complete raw value', async () => {
    const body = 'test-value-0000%';
    const raw = '  ' + body;
    const valid = 'test-value-0000/otlp';
    const encoded = 'test-value-0000%2Fotlp';
    await verify({ effective: {}, env: { OTEL_EXPORTER_OTLP_HEADERS: 'X-Api-Key=' + raw + ',X-Token=' + encoded } },
      [echo(raw), echo(body), 'Memo=' + body.slice(0, 8), 'Memo=' + raw.slice(0, 9), echo(valid), echo(encoded)], [
      { text: raw }, { text: body, wholeOnly: true }, { text: valid }, { text: encoded },
    ]);
  });

  test('consumer parity / empty header names do not admit a scheme token', async () => {
    const otlp = 'test-value-0000-otlp';
    const anthropic = 'test-value-0000-anthropic';
    await verify({ effective: {}, env: { OTEL_EXPORTER_OTLP_HEADERS: ' =Bearer%20' + otlp,
      ANTHROPIC_CUSTOM_HEADERS: ' : Bearer ' + anthropic } }, [echo(otlp), echo(anthropic)], []);
  });

  for (const variable of ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
    'OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS'] as const) {
    const general = variable === 'OTEL_EXPORTER_OTLP_HEADERS';
    const short = 'test-00';
    const written = '%74%65%73%74%2D%30%30;note=%20example';
    const malformed = 'test-value-0000%zz';
    const token = 'test-value-0000/otlp';
    const encoded = 'test-value-0000%2Fotlp';
    const withProperty = encoded + ';note=%20details';
    test(`consumer parity / ${variable} / properties end the exporter value`, async () => {
      await verify({ effective: {}, env: { [variable]: `X-Key=${written},X-Token=${withProperty}` } },
        [echo(written), echo(short + ';note= example'), echo(short), echo(withProperty), echo(token), echo(encoded), echo(token + ';note= details')], [
          { text: token }, { text: encoded }, ...general ? [{ text: written }, { text: withProperty }] : [],
        ]);
    });
    test(`consumer parity / ${variable} / malformed names and values`, async () => {
      const malformedNameValue = 'test-value-0000-raw-name';
      await verify({ effective: {}, env: { [variable]: `X-Key=${malformed},X-Api-Key%zz=${malformedNameValue},X-Token=${encoded}` } },
        [echo(malformed), echo(malformedNameValue), echo(token), echo(encoded)],
        [{ text: token }, { text: encoded }, ...general ? [{ text: malformed }, { text: malformedNameValue }] : []]);
    });
    test(`review 45 B / ${variable} / bare name clears only a raw assignment`, async () => {
      await verify({ effective: {}, env: { [variable]: `X-Key=${malformed},X-Key,X-Token=${encoded},X-Token` } },
        [echo(malformed), echo(token), echo(encoded)], [{ text: token }, { text: encoded }]);
    });
    test(`consumer parity / ${variable} / duplicate headers use the last accepted pair`, async () => {
      const discarded = 'test-value-0000-discarded';
      await verify({ effective: {}, env: { [variable]: `X-Key=${discarded},X-Key=${encoded},X-Key=${malformed}` } },
        [echo(discarded), echo(token), echo(encoded), echo(malformed)],
        [{ text: token }, { text: encoded }, ...general ? [{ text: malformed }] : []]);
    });
  }

  test('review 45 B / Claude headers keep the last exact name, including empty values', async () => {
    const old = 'test-value-0000-old';
    const latest = 'test-value-0000-latest';
    const cleared = 'test-value-0000-cleared';
    const distinct = 'test-value-0000-distinct';
    const headers = `X-Key: ${old}\nX-Key: ${latest}\nX-Token: ${cleared}\nX-Token:\nx-key: ${distinct}`;
    await verify({ effective: {}, files: { 'home/.claude/settings.json': JSON.stringify({ env: { ANTHROPIC_CUSTOM_HEADERS: headers } }) } },
      [old, latest, cleared, distinct].map(echo), [{ text: latest }, { text: distinct }]);
  });

  for (const [name, document] of [
    ['invalid syntax', 'test-value-0000-host-prose'],
    ['invalid schema', JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'test-value-0000-host-prose' }, pid: 'wrong' })],
  ] as const) {
    test(`review 45 B / Claude host credentials reject ${name}`, async () => {
      await verify({ effective: {}, files: { 'proj/host.json': document }, env: {
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', CLAUDE_CODE_HOST_CREDS_FILE: '${root}/proj/host.json',
      } }, [echo('test-value-0000-host-prose'), echo(document)], []);
    });
  }

  registerGoogleCredentialControls(verify, echo);

  test('review 45 B / worker exports protect the exact PEM and its whole reading', async () => {
    const passphrase = 'test-value-0000-fixture-passphrase';
    const seed = Buffer.from('test-value-0000-fake-key-material').subarray(0, 32);
    const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
      type: 'pkcs8', format: 'der' });
    const encrypted = String(key.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }));
    const opened = String(key.export({ type: 'pkcs8', format: 'pem' }));
    assert.equal(opened.length, 119);
    await verify({ effective: {}, declared: [encrypted, passphrase] },
      ['Report: ' + opened.slice(0, 59), 'Report: ' + opened.slice(0, 60), echo(opened), echo(opened.trim())],
      [{ text: opened }, { text: opened.trim(), wholeOnly: true }]);
  });

});
