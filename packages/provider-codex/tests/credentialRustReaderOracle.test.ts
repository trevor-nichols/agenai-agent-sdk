import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { CODEX_RUST_CREDENTIAL_READERS } from '../src/node/credentialConsumers.js';
import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const body = 'test-value-0000';
const astral = body + '😀';
const replacement = 'Memo=[REDACTED].';
const echo = (text: string) => 'Memo=' + text + '.';
const env = (home: string) => ({ HOME: home, CODEX_HOME: join(home, '.codex') });

interface Case {
  readonly label: string;
  readonly run: (t: TestContext) => Promise<void>;
}

const cases = {
  dotenv: [{
    label: 'scalar before a Rust-whitespace comment and format data inside a quote',
    async run(t) {
      const raw = body + '\ufeff\u2029' + 'value';
      const home = await layers(t, { '.codex/.env':
        `OPENAI_API_KEY=${astral}\u0085# fixture comment\r\nGITHUB_TOKEN='${raw}'\r\n` });
      assert.deepEqual(await publishedMessageBatch({}, env(home), [echo(astral), echo(raw), echo(raw.replace('\ufeff', ''))]),
        [replacement, replacement, echo(raw.replace('\ufeff', ''))]);
    },
  }],
  toml: [{
    label: 'literal backslashes and basic astral escapes retain their authored spelling',
    async run(t) {
      const basic = body + String.raw`\U0001F600` + '\r\nmore';
      const literal = 'test-value-0001' + String.raw`\n` + '\r\nmore';
      const home = await layers(t, { '.codex/environments.toml': `[[environments]]\nid="fixture"\nurl="wss://127.0.0.1:9"\n
auth_bearer_token = """${basic}"""
[[environments]]
id="local-fixture"
program="fixture"
[environments.env]
"" = "test-value-0002-ordinary"
FIXTURE_TOKEN = '''${literal}'''
` });
      const probes = [basic, astral + '\nmore', literal, literal.replace('\r\n', '\n'), 'test-value-0002-ordinary'];
      assert.deepEqual(await publishedMessageBatch({}, env(home), probes.map(echo)),
        [replacement, replacement, replacement, replacement, echo(probes[4]!)]);
    },
  }, {
    label: 'control characters and malformed basic escapes reject the credential',
    async run(t) {
      for (const raw of [body + '\rmore', body + '\u0001more', body + '\\' + '\u2028more']) {
        const home = await layers(t, { '.codex/environments.toml':
          '[[environments]]\nid="fixture"\nurl="wss://127.0.0.1:9"\nauth_bearer_token="""' + raw + '"""\n' });
        assert.deepEqual(await publishedMessageBatch({}, env(home), [echo(raw)]), [echo(raw)]);
      }
    },
  }],
  awsProfile: ['config', 'credentials'].map((file): Case => ({
    label: `${file}: ASCII folding, literal escapes and a Unicode lookalike`,
    async run(t) {
      const raw = '"' + astral + String.raw`\n` + '\u0085"';
      const home = await layers(t, { ['.aws/' + file]: `[default]\r\nAWS_SECRET_ACCESS_KEY\t= \t${raw}\t\r\naws_secret_access_Key=${body}\r\n` });
      assert.deepEqual(await publishedMessageBatch({}, env(home), [echo(raw), echo(body)]), [replacement, echo(body)]);
    },
  })),
  awsWebIdentity: [
    { label: 'strict UTF-8 and retained Unicode line separators', async run(t) {
      const home = await layers(t, {});
      const file = join(home, 'token');
      const text = astral + '\u2028more\r';
      await writeFile(file, text);
      assert.deepEqual(await publishedMessageBatch({}, { ...env(home), AWS_WEB_IDENTITY_TOKEN_FILE: file }, [echo(text)]), [replacement]);
      await writeFile(file, Buffer.concat([Buffer.from(astral), Buffer.from([0xff])]));
      assert.deepEqual(await publishedMessageBatch({}, { ...env(home), AWS_WEB_IDENTITY_TOKEN_FILE: file }, [echo(astral + '\ufffd')]), [echo(astral + '\ufffd')]);
    } },
  ],
  otlp: [{
    label: 'Rust trim, ASCII names, strict percent fallback and scalar offsets',
    async run() {
      const decoded = astral + '\tend';
      const authored = body + '%F0%9F%98%80%+9end';
      const broken = '  test-value-0001%FFend';
      const ordinary = 'test-value-0002';
      const input = `\u0085x-api-key=\u0085${authored}\u0085,=\t${ordinary},x-other-key=${broken}\r\n`;
      assert.deepEqual(await publishedMessageBatch({}, { OTEL_EXPORTER_OTLP_HEADERS: input },
        [echo(decoded), echo(authored), echo(broken), echo(ordinary)]), [replacement, replacement, replacement, echo(ordinary)]);
    },
  }],
  http: [{
    label: 'HeaderValue accepts HTAB and obs-text and discards LF and DEL',
    async run() {
      const valid = astral + '\tmore';
      const invalid = [body + '\nline', 'test-value-0001\u007fdel'];
      const config = { model_providers: { fixture: { env_http_headers: {
        'x-fixture-token': 'FIXTURE_VALUE', 'x-other-token': 'FIXTURE_LF', 'x-last-token': 'FIXTURE_DEL',
      } } } };
      assert.deepEqual(await publishedMessageBatch(config, {
        FIXTURE_VALUE: valid, FIXTURE_LF: invalid[0]!, FIXTURE_DEL: invalid[1]!,
      }, [echo(valid), ...invalid.map(echo)]), [replacement, ...invalid.map(echo)]);
    },
  }],
} satisfies Record<keyof typeof CODEX_RUST_CREDENTIAL_READERS, readonly Case[]>;

for (const [reader, checks] of Object.entries(cases)) {
  for (const { label, run } of checks) test(`Rust credential reader / ${reader} / ${label}`, run);
}
