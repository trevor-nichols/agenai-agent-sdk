import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { d56ReferenceSpans, type D56Spelling } from './support/d56Reference.js';
import { layers } from './support/redactedLayerReplay.js';

const core = 'test-value-0000a';
const other = 'test-value-0001-control';
const namedConfig = '.config/gcloud/configurations/config_default';
const dotenvFile = '.codex/.env';
const gcloudInstall = 'fixture-sdk/properties';
const fixtureRoot = '<fixture-root>';
const unicodeSpace = [9, 11, 12, 32, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
  0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000];
const pythonExtra = [0x1c, 0x1d, 0x1e, 0x1f];
const formats = [0xfeff, 0x180e, 0x200b, 0x2060];
const boundaries = [...unicodeSpace, ...pythonExtra, ...formats];
type Files = Readonly<Record<string, string>>;
type Messages = readonly (string | readonly string[])[];
interface Route {
  readonly name: string;
  readonly files: (value: string, followed: boolean) => Files;
  readonly exact: (value: string, code: number) => string;
  readonly pythonFallback?: true;
  readonly env?: (home: string) => Record<string, string>;
}

const interior = (value: string, code: number) => unicodeSpace.includes(code) ? core : value;
const dotenv = (quote: string): Route => ({
  name: quote ? `dotenv ${quote === '"' ? 'double' : 'single'}-quoted` : 'dotenv unquoted',
  files: (value, followed) => ({ [dotenvFile]: `OPENAI_API_KEY=${quote}${value}${quote}\n${followed ? 'OTHER=ordinary\n' : ''}` }),
  exact: (value, code) => quote ? value : interior(value, code),
});
const gcloud = (file: string): Route => ({
  name: file === namedConfig ? 'gcloud named configuration' : 'gcloud installation properties',
  files: (value, followed) => ({
    [file]: '[proxy]\npassword = ' + value + (followed ? '\n[core]\n' : '\n'),
    ...(file === gcloudInstall ? { 'fixture-sdk/bin/gcloud': '' } : {}),
  }),
  exact: (value, code) => pythonExtra.includes(code) ? core : interior(value, code),
  ...(file === gcloudInstall ? { env: (home: string) => ({ PATH: join(home, 'fixture-sdk/bin') }) } : {}),
});
const google = (format?: 'text' | 'json'): Route => ({
  name: 'external account ' + (format ?? 'default text') + ' subject',
  files: (value, followed) => ({
    'subject.txt': format === 'json' ? JSON.stringify({ subject_token: value, ...(followed ? { issuer: 'ordinary' } : {}) }) : value,
    'account.json': JSON.stringify({
      type: 'external_account', audience: '//iam.googleapis.com/projects/00000000/locations/global/workloadIdentityPools/fixture/providers/fixture',
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: 'http://127.0.0.1:9/token', credential_source: {
      file: fixtureRoot + '/subject.txt', ...(format === undefined ? {} : { format: { type: format, subject_token_field_name: 'subject_token' } }),
    } }),
  }),
  exact: (value) => value,
  env: (home) => ({ GOOGLE_APPLICATION_CREDENTIALS: join(home, 'account.json') }),
});

const awsProfile = (file: string, field: string): Route => ({
  name: `AWS ${file} ${field}`,
  files: (value, followed) => ({
    ['.aws/' + file]: `[default]\n${field}=${value}\n${followed ? '[profile after]\nregion=ordinary\n' : ''}`,
  }),
  exact: (value, code) => code === 9 || code === 32 ? core : value,
});

const tokenFile = (variable: string): Route => ({
  name: variable,
  files: (value) => ({ 'token.txt': value }),
  exact: (value) => value,
  ...(variable === 'CLOUDSDK_AUTH_ACCESS_TOKEN_FILE' ? { pythonFallback: true } : {}),
  env: (home) => ({ [variable]: join(home, 'token.txt') }),
});

const environmentToml: Route = {
  name: 'environments TOML bearer',
  files: (value, followed) => ({
    '.codex/environments.toml': `[[environments]]\nid='fixture'\nurl="wss://127.0.0.1:9"\nauth_bearer_token=${JSON.stringify(value)}\n${followed ? 'initialize_timeout_sec=10\n' : ''}`,
  }),
  exact: (value) => value,
};

async function publish(t: TestContext, route: Pick<Route, 'env'>, files: Files, messages: Messages) {
  const home = await layers(t, files);
  for (const [file, contents] of Object.entries(files)) {
    if (contents.includes(fixtureRoot)) await writeFile(join(home, file), contents.replaceAll(fixtureRoot, home));
  }
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), ...route.env?.(home) };
  return publishedMessageBatch({ model_provider: 'gcp' }, env, messages);
}

function probes(value: string): Messages {
  const prefix = (text: string, cut: number) => 'Memo=' + text.slice(0, cut);
  return ['Memo=' + value + '.', 'Memo=' + core + '.', prefix(core, 8), prefix(value, 8), prefix(value, 9),
    prefix(value, 9) + '!', [prefix(value, 8), value.slice(8) + '.']];
}

function expected(messages: Messages, exact: string, code: number, pythonFallback: boolean) {
  const outputTrim = [...unicodeSpace, ...formats].includes(code) || (pythonFallback && pythonExtra.includes(code));
  const readings = outputTrim && exact !== core ? [exact, core] : [exact];
  const spellings: D56Spelling[] = [];
  for (const write of [(text: string) => text, (text: string) => JSON.stringify(text).slice(1, -1)]) {
    const exactLength = write(exact).length;
    for (const reading of readings) spellings.push({ text: write(reading), exactLength });
  }
  return messages.map((message) => d56ReferenceSpans((typeof message === 'string' ? [message] : message)
    .map((text) => ({ value: 0, text })), spellings).stream);
}

const routes = [
  dotenv(''), dotenv('"'), dotenv("'"), gcloud(namedConfig), gcloud(gcloudInstall), google(), google('text'), google('json'),
  ...['config', 'credentials'].flatMap((file) => ['aws_secret_access_key', 'aws_session_token'].map((field) => awsProfile(file, field))),
  tokenFile('AWS_WEB_IDENTITY_TOKEN_FILE'), tokenFile('AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'),
  tokenFile('CLOUDSDK_AUTH_ACCESS_TOKEN_FILE'), environmentToml,
];

for (const route of routes) {
  test(`consumer boundary / ${route.name}`, { timeout: 120_000 }, async (t) => {
    let scenarios = 0;
    for (const code of boundaries) for (const edge of ['start', 'end'] as const) for (const followed of [false, true]) {
      // An extra section/property has no relationship to the credential's D56 interval.
      if (followed && (route.name.endsWith('text subject') || route.name.endsWith('_FILE'))) continue;
      if (route.name === 'environments TOML bearer' && (code === 11 || code === 12 || pythonExtra.includes(code))) continue;
      if (route.name === 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE' && (code === 11 || code === 12 || pythonExtra.includes(code))) continue;
      const pad = String.fromCodePoint(code);
      const value = edge === 'start' ? pad + core : core + pad;
      const messages = probes(value);
      assert.deepEqual(await publish(t, route, route.files(value, followed), messages),
        expected(messages, route.exact(value, code), code, route.pythonFallback === true), `U+${code.toString(16)} ${edge}, followed=${followed}`);
      scenarios++;
    }
    t.diagnostic(`${scenarios} scenarios, ${scenarios * probes(core).length} public assistant publications`);
  });
}

for (const file of ['config', 'credentials']) {
  test(`AWS ${file} distinguishes ASCII case from a Unicode lookalike`, async (t) => {
    const section = file === 'config' ? 'profile other' : 'other';
    const files = { ['.aws/' + file]:
      '[default]\naws_secret_access_Key = ' + core + '\n[' + section + ']\nAWS_SECRET_ACCESS_KEY = ' + other + '\n' };
    const messages = ['Memo=' + core + '.', 'Memo=' + other + '.'];
    assert.deepEqual(await publish(t, {}, files, messages),
      ['Memo=' + core + '.', 'Memo=[REDACTED].']);
  });
}

for (const file of [namedConfig, gcloudInstall]) {
  test(`gcloud ${file} folds option names, preserves section case and joins continuation lines`, async (t) => {
    const path = 'token.txt';
    const password = core + ' # literal comment\n' + other;
    const route = gcloud(file);
    const files = { ...route.files('', false), [file]: '[Proxy]\npassword = ' + core + '\n' +
      '[proxy]\nPaSsWoRd = ' + core + ' # literal comment\n; ignored comment\n  ' + other + '\n' +
      '[auth]\nACCESS_TOKEN_FILE = ' + fixtureRoot + '/' + path + '\n', [path]: 'test-value-0002-path' };
    const messages = ['Memo=' + core + '.', 'Memo=' + password + '.', 'Memo=test-value-0002-path.'];
    assert.deepEqual(await publish(t, route, files, messages), [messages[0], 'Memo=[REDACTED].', 'Memo=[REDACTED].']);
  });
}

test('Google text subjects retain both file and Python newline spellings', async (t) => {
  const route = google('text');
  const text = '\ufeff' + core + '\r\n' + other + '\r';
  const native = '\ufeff' + core + '\n' + other + '\n';
  const messages = ['Memo=' + text + '.', 'Memo=' + native + '.'];
  assert.deepEqual(await publish(t, route, route.files(text, false), messages), ['Memo=[REDACTED].', 'Memo=[REDACTED].']);
});

test('a selected Google JSON subject key is exact, including Unicode case', async (t) => {
  const route = google('json');
  const files = { ...route.files(other, false), 'subject.txt': JSON.stringify({ Subject_Token: core, subject_toKen: core, subject_token: other }) };
  const messages = ['Memo=' + core + '.', 'Memo=' + other + '.'];
  assert.deepEqual(await publish(t, route, files, messages), ['Memo=' + core + '.', 'Memo=[REDACTED].']);
});

test('dotenv comments and quoted continuation follow dotenvy rather than ECMAScript whitespace', async (t) => {
  const source = `OPENAI_API_KEY=${core}\u0085# ignored\nGITHUB_TOKEN="${other}\ncontinued"\nGH_TOKEN=test-value-0002\ufeff#literal\n`;
  const values = [core, other + '\ncontinued', 'test-value-0002\ufeff#literal'];
  const messages = values.map((value) => 'Memo=' + value + '.');
  assert.deepEqual(await publish(t, {}, { [dotenvFile]: source }, messages), values.map(() => 'Memo=[REDACTED].'));
});

test('dotenv variable names remain case-sensitive and reject a Unicode lookalike', async (t) => {
  const files = { [dotenvFile]: `OPENAI_API_KEY=${core}\nopenai_api_key=${other}\nOPENAI_API_KEY=test-value-0002-actual\n` };
  const messages = ['Memo=' + core + '.', 'Memo=' + other + '.', 'Memo=test-value-0002-actual.'];
  assert.deepEqual(await publish(t, {}, files, messages), [messages[0], messages[1], 'Memo=[REDACTED].']);
});

test('TOML treats U+FEFF before a later field as a syntax error', async (t) => {
  const files = { '.codex/environments.toml': `[[environments]]\nid="fixture"\n\ufeffauth_bearer_token="${core}"\n` };
  const messages = ['Memo=' + core + '.'];
  assert.deepEqual(await publish(t, {}, files, messages), messages);
});

test('quoted TOML keys and multiline basic strings retain their exact written spelling', async (t) => {
  const raw = 'test-value-\\\r\n  0000a';
  const files = { '.codex/environments.toml': '[[environments]]\nid="fixture"\nurl="wss://127.0.0.1:9"\n' +
    '"auth_bearer_token" = """\r\n' + raw + '"""\n' +
    '[[environments]]\nid=\"local-fixture\"\nprogram=\"fixture\"\n[environments.env]\n"X-ToKen" = "' + other + '"\n' };
  const messages = ['Memo=' + core + '.', 'Memo=' + raw + '.', 'Memo=' + other + '.'];
  assert.deepEqual(await publish(t, {}, files, messages), ['Memo=[REDACTED].', 'Memo=[REDACTED].', messages[2]]);
});

test('gcloud token-file stripped reading inherits the exact opaque measurement', async (t) => {
  const route = tokenFile('CLOUDSDK_AUTH_ACCESS_TOKEN_FILE');
  const trimmed = 'Signature test-value-0000x';
  const raw = '\u001c' + trimmed;
  const messages = ['Memo=' + raw + '.', 'Memo=' + trimmed + '.', 'Memo=Signature tes', 'Memo=Signature test',
    'Memo=\u001cSignature tes'];
  assert.deepEqual(await publish(t, route, route.files(raw, false), messages),
    ['Memo=[REDACTED].', 'Memo=[REDACTED].', messages[2], 'Memo=[REDACTED]', 'Memo=[REDACTED]']);
});

test('a retained final line terminator contributes both credential spellings', async (t) => {
  const routes = [google(), google('json'), dotenv("'"), tokenFile('AWS_WEB_IDENTITY_TOKEN_FILE'), environmentToml];
  let publications = 0;
  for (const route of routes) for (const ending of ['\n', '\r\n', '\r']) {
    const raw = core + ending;
    const messages = ['Memo=' + core + '.', 'Memo=' + raw + '.', 'Memo=' + core.slice(0, 8) + '!',
      'Memo=' + core.slice(0, 8), 'Memo=' + core.slice(0, 9)];
    assert.deepEqual(await publish(t, route, route.files(raw, false), messages),
      ['Memo=[REDACTED].', 'Memo=[REDACTED].', messages[2], messages[3], 'Memo=[REDACTED]'], `${route.name}, ${JSON.stringify(ending)}`);
    publications += messages.length;
  }

  // A double LF exercises the single-terminator and fully trimmed readings separately.
  const route = google();
  const raw = core + '\n\n';
  const messages = ['Memo=' + raw + '.', 'Memo=' + core + '\n.', 'Memo=' + core + '.'];
  assert.deepEqual(await publish(t, route, route.files(raw, false), messages),
    ['Memo=[REDACTED].', 'Memo=[REDACTED].', 'Memo=[REDACTED].']);
  t.diagnostic(`${routes.length * 3 + 1} final-terminator scenarios, ${publications + messages.length} public assistant publications`);
});

test('gcloud defaults apply to an existing proxy section', async (t) => {
  const declaration = '[DEFAULT]\npassword=' + core + '\n';
  const messages = ['Memo=' + core + '.'];
  assert.deepEqual(await publish(t, {}, { [namedConfig]: declaration + '[core]\n' }, messages), messages);
  assert.deepEqual(await publish(t, {}, { [namedConfig]: declaration + '[proxy]\n' }, messages), ['Memo=[REDACTED].']);
});
