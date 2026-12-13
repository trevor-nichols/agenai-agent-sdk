import { describe } from 'node:test';

import { credentialCaseTest } from './support/credentialCaseLog.js';
import { googleSubject } from './support/credentialRuleGoogleControls.js';
import type { D56Claim } from './support/d56Oracle.js';
import { fromProvider, verify, type Fixture } from './support/credentialRulePublication.js';

const test = credentialCaseTest('G-O1');

describe('consumer parsing preserves the right format characters and field names', { concurrency: 4 }, () => {
  for (const [side, code] of [['leading', 0xfeff], ['trailing', 0xfeff], ['leading', 0x0085], ['trailing', 0x0085],
    ['leading', 0x200b], ['trailing', 0x200b], ['leading', 0x2060], ['trailing', 0x2060]] as const) {
    const mark = String.fromCodePoint(code);
    const label = 'U+' + code.toString(16).toUpperCase().padStart(4, '0');
    const pad = (value: string) => side === 'leading' ? mark + value : value + mark;
    for (const quoted of [false, true]) {
      for (const followed of [false, true]) {
        test(label + ' ' + side + (quoted ? ' quoted' : ' unquoted') + (followed ? ' interior line' : ' final line'), async () => {
          const probes: string[] = [];
          const claims: D56Claim[] = [];
          const fake = (suffix: string) => suffix + '-test-value-0000';
          const add = (plain: string, parsed: string) => {
            claims.push({ text: parsed });
            if (parsed === pad(plain)) claims.push({ text: plain, wholeOnly: true });
            const half = Math.ceil(parsed.length / 2);
            probes.push('Show ' + parsed + '.', 'Show ' + plain + '.', 'Memo=' + parsed.slice(0, half - 1), 'Memo=' + parsed.slice(0, half));
          };
          const npm = fake('npm-file');
          const npmEnv = fake('npm-env');
          const npmExpanded = fake('npm-expanded');
          const aws = fake('aws-profile');
          const googleJson = fake('google-json');
          const googleFile = fake('google-file');
          const saved = fake('saved-store');
          const config = fake('opencode-config');
          // @npmcli/config trim happens after ini decoding and before interpolation. Smithy trims the line and preserves quotes.
          const npmParsed = code === 0xfeff ? npm : pad(npm);
          const awsParsed = quoted ? '"' + pad(aws) + '"' : code === 0xfeff ? aws : pad(aws);
          const googleText = pad(googleFile) + (followed ? '\nfixture-second-line' : '');
          add(npm, npmParsed);
          add(npmEnv, code === 0xfeff ? npmEnv : pad(npmEnv));
          add(npmExpanded, pad(npmExpanded));
          add(aws, awsParsed);
          add(googleJson, pad(googleJson));
          add(googleFile, googleText);
          add(saved, pad(saved));
          add(config, pad(config));
          const ordinary = [fake('wrong-npm-field'), fake('wrong-aws-field'), fake('wrong-json-field')];
          probes.push(...ordinary.map((value) => 'Show ' + value + '.'));
          const files = {
            'home/.npmrc': '//localhost/:_authToken=' + (quoted ? JSON.stringify(pad(npm)) : pad(npm)) + (followed ? '\nregistry=http://127.0.0.1:1' : ''),
            'home/.aws/credentials': '[default]\nAWS_SESSION_TOKEN=' + ordinary[1] + '\naws_session_token=' + (quoted ? '"' + pad(aws) + '"' : pad(aws))
              + (followed ? '\nregion=local-fixture' : ''),
            'home/.local/share/opencode/auth.json': JSON.stringify({ fixture: { type: 'api', key: pad(saved) } }),
            'home/.config/gcloud/application_default_credentials.json': JSON.stringify({ type: 'external_account', audience: 'fixture-audience',
              credential_source: { file: 'subject-token.txt' } }),
            'proj/subject-token.txt': googleText,
            'proj/authorized-user.json': JSON.stringify({ type: 'authorized_user', client_id: 'fake', client_secret: 'fake', refresh_token: pad(googleJson), Refresh_Token: ordinary[2] }),
          };
          const env = { npm_config_KEY: pad(npmEnv), npm_config_otp: '${FIXTURE_EXPANDED_PADDING}', FIXTURE_EXPANDED_PADDING: pad(npmExpanded),
            'npm_config_//localhost/:_AUTHTOKEN': ordinary[0]!, GOOGLE_APPLICATION_CREDENTIALS: 'authorized-user.json' };
          await verify({ effective: fromProvider(pad(config)), files, env }, probes, claims);
        });
      }
    }
  }
});

test('a padded saved key keeps its exact D56 accounting', async () => {
  const scheme = 'Signature ';
  const text = scheme + '7xy';
  const padded = '\uFEFF' + text + '\uFEFF';
  const claims: D56Claim[] = [
    { text: padded },
    { text, wholeOnly: true },
  ];
  const files = { 'home/.local/share/opencode/auth.json': JSON.stringify({ fixture: { type: 'api', key: padded } }) };
  await verify({ effective: {}, files }, ['Echo ' + padded + '.', 'Echo ' + text + '.', 'Memo=\uFEFFSignature',
    'Memo=Signature', ' 7x is a sample.'], claims);
});

describe('consumer readings on public output', { concurrency: 4 }, () => {
  const inferenceFloor = 8;
  for (const [name, leading, trailing] of [
    ['LF', '', '\n'], ['CRLF', '', '\r\n'], ['CR', '', '\r'],
    ['BOM', '', '\uFEFF'], ['NEL and format', '\u0085', '\u200B'],
    ['format and CRLF', '\t', '\u2060\r\n'],
  ] as const) {
    for (const size of [5, 6, 7, 8, 9, 16]) {
      test(`readings / Google text / ${name} / body ${size}`, async () => {
        const body = 'test-value-0000x'.slice(0, size);
        const exact = leading + body + trailing;
        const withoutEnding = exact.slice(0, exact.length - (name === 'CRLF' || name === 'format and CRLF' ? 2
          : name === 'LF' || name === 'CR' ? 1 : 0));
        const claims: D56Claim[] = exact.length < inferenceFloor ? [] : [
          { text: exact }, { text: body, wholeOnly: true },
          ...withoutEnding === exact || withoutEnding === body ? [] : [{ text: withoutEnding, wholeOnly: true as const }],
        ];
        const readings = [exact, body, withoutEnding];
        const probes = [...new Set(readings.map((text) => 'Value=<' + text + '> today.'))];
        for (const text of [exact, body]) {
          for (const half of new Set([Math.ceil(body.length / 2), Math.ceil(exact.length / 2)])) {
            const prefix = text.slice(0, half);
            probes.push('Memo=' + prefix, 'Memo=' + prefix + '! diverged', prefix);
          }
        }
        await verify(googleSubject(exact), probes, claims);
      });
    }
  }

  const credentialSources = {
    'provider field': (value: string): Fixture => ({ effective: fromProvider(value) }),
    'saved API key': (value: string): Fixture => ({ effective: {},
      files: { 'home/.local/share/opencode/auth.json': JSON.stringify({ fixture: { type: 'api', key: value } }) } }),
    'Google text': googleSubject,
  };
  for (const [source, fixture] of Object.entries(credentialSources)) {
    for (const [shape, value] of [
      ['genuine scheme', ' Negotiate '], ['single-token scheme', '\u2060aPi-ToKeN\u0085'],
      ['blank', '      \uFEFF  '], ['format only', '\u2060\u200B\uFEFF\u0085\r\n'],
    ] as const) {
      test(`readings / ${source} / ${shape}`, async () => {
        await verify(fixture(value), ['Please' + value + 'now.', 'Please Negotiate now.', 'Please aPi-ToKeN now.'], []);
      });
    }
  }

  test('readings / AWS web identity keeps padding and protects the whole body', async () => {
    const body = 'test-value-0000x';
    const padded = '   ' + body + '   ';
    await verify({ effective: {}, files: { 'proj/web-identity.txt': padded }, env: { AWS_WEB_IDENTITY_TOKEN_FILE: 'web-identity.txt' } },
      ['Value=<' + padded + '>.', 'Value=<' + body + '>.', 'Memo=' + body.slice(0, 8),
        'Memo=' + padded.slice(0, 10), 'Memo=' + padded.slice(0, 11)],
      [{ text: padded }, { text: body, wholeOnly: true }]);
  });
});
