import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { googleAccountAccepted, googleExecutableTokenField, googleRecord, selectGoogleCredentialSource } from '../src/node/googleCredentialSource.js';
import { parsePythonProperties } from '../src/node/pythonConfigParser.js';
import { parsePythonJson, pythonJsonSent } from '../src/node/pythonJson.js';
import { CPYTHON_ASSIGNED_NONPRINTABLE, CPYTHON_PRINTABLE, CPYTHON_UNICODE_VERSION } from '../src/node/pythonUnicode.generated.js';
import { pythonIsSpace, pythonSplitlines, pythonStrip } from '../src/node/pythonStrings.js';
import { layers } from './support/redactedLayerReplay.js';

type Queries = readonly (readonly [string, string])[];
type Input = readonly ['string' | 'json' | 'cache' | 'constructor' | 'str', string] |
  readonly ['properties', string, Queries] | readonly ['account', string, boolean];
const queries = [['proxy', 'password'], ['proxy', 'ordinary'], ['DEFAULT', 'password'], ['auth', 'access_token_file']] as const;
const now = 2_000_000_000;
const fake = 'test-value-0000';
const account = (credential_source: unknown, type = 'external_account') => ({ type, credential_source });

const edges = ['', ...Array.from({ length: 33 }, (_, index) => String.fromCharCode(index)),
  '\x7f', '\x85', '\xa0', '\u1680', ...Array.from({ length: 11 }, (_, index) => String.fromCharCode(0x2000 + index)),
  '\u200b', '\u2028', '\u2029', '\u202f', '\u205f', '\u2060', '\u3000', '\ufeff', '\u{e0020}', '\ud800', '😀'];
const tag = (value: string) => JSON.stringify(value);

function generated(): Input[] {
  const inputs: Input[] = [];
  for (const left of edges) for (const right of edges) {
    inputs.push(['string', left + fake + right], ['string', left + right]);
  }
  const values = ['NaN', '-Infinity', 'Infinity', 'null', 'true', 'false', '0', '1e400', '[]', '{}', tag(fake),
    tag('NaN'), tag('-Infinity'), 'undefined', '00', '-NaN', '+Infinity', '[NaN, Infinity, -Infinity]'];
  for (const value of values) {
    inputs.push(['json', value], ['json', '{"value":' + value + ',"last":1,"last":2}']);
    for (const edge of edges) inputs.push(
      ['json', '{' + tag(edge) + ':' + edge + value + '}'],
      ['json', '[' + value + edge + ',' + tag(edge) + ']'],
    );
  }

  const lines = ['', '# comment', '; comment', '[DEFAULT]', '[proxy]', '[other\u2028section]',
    '[proxy] trailing text', '[]', '[auth]', 'ordinary=#inline', '=ordinary=empty', ':ordinary=empty',
    'malformed', 'PASSWORD=duplicate', 'ordinary:alternate=delimiter', 'test-value-0001'];
  for (const edge of edges) for (const line of lines) inputs.push(
    ['properties', '[DEFAULT]\r\npassword=default\r[proxy]\npassword=' + edge + fake + edge + '\r\n' + edge + line, queries],
    ['properties', '[proxy]\n' + edge + 'password=' + fake + '\n' + '\t' + edge + line, queries],
  );

  const fields = [undefined, null, false, true, 0, 1, '', 'text', 'json', 'other', [], [0], {}, { other: true }];
  for (const value of fields) for (const path of ['subject', 'subject ', ' ']) {
    inputs.push(
      ['account', JSON.stringify(account({ file: path, format: { type: value, subject_token_field_name: ' ' } })), false],
      ['account', JSON.stringify(account({ file: path, url: value, headers: { password: fake } })), false],
      ['account', JSON.stringify(account({ file: path, environment_id: value })), false],
      ['account', JSON.stringify(account({ executable: { output_file: path, command: value } })), true],
      ['account', JSON.stringify(account({ executable: { output_file: path, command: 'fixture', timeout_millis: value } })), true],
      ['account', JSON.stringify(account({ certificate: { certificate_config_location: path, use_default_certificate_config: value } })), false],
    );
  }
  for (const path of ['subject', 'subject ']) for (const field of [...values, '1', '1.0', '-1', '-1e0']) {
    inputs.push(['account', '{"type":"external_account","credential_source":{"file":' + tag(path) +
      ',"format":{"type":"json","subject_token_field_name":' + field + '}}}', false]);
  }
  for (const token of ['jwt', 'id_token', 'saml2', 'unknown']) for (const value of values) {
    const raw = '{"token_type":"urn:ietf:params:oauth:token-type:' + token + '","expiration_time":4102444800,"version":1,';
    for (const field of ['success', 'version', 'expiration_time']) inputs.push(['cache', raw + '"success":true,' + tag(field) + ':' + value + '}']);
  }
  // A value whose first line is empty, then continuation lines with blank, whitespace-only and comment lines between.
  for (const first of ['', ' ', '\t', '\xa0', '\u2003', '\u001c', '\f']) for (const between of ['', '\n', '\n \n', '\n# note\n', '\n\u3000\n', '\n;\n']) {
    inputs.push(
      ['properties', '[proxy]\npassword =' + first + between + '\n  ' + fake + first + '\n' + between, queries],
      ['properties', '[auth]\naccess_token_file =' + first + '\n\t/fixture/token' + between + '\n  ' + first + '\n', queries],
      ['properties', '[proxy]\npassword = ' + fake + first + between + '\n ' + first + fake + '\n\n', queries],
    );
  }
  for (const record of constructorRecords()) inputs.push(['constructor', JSON.stringify(record)]);
  // What google-auth's urlencode and "%s:%s" send of a credential field: str() of the value json.loads decoded.
  for (const number of ['0', '-0', '7', '-12', '12345678', '9007199254740993', '-123456789012345678901234567890', '1.0', '-0.0', '0.1',
    '1e1', '1E+5', '1e15', '1e16', '1.5e16', '12345678901234567.0', '1e22', '1e-4', '1e-5', '1.25e-7', '123.456', '5e-324',
    '1.7976931348623157e308', '1e400', '-1e400', '0.30000000000000004', '100', '1.23456789012345678', 'NaN', 'Infinity', '-Infinity']) {
    for (const value of [number, '[' + number + ']']) inputs.push(['str', '{"v":' + value + '}'], ['str', '[' + value + ']']);
  }
  for (const value of ['true', 'false', 'null', '[]', '{}', '"text"', '""', '{"a":1}']) inputs.push(['str', '{"v":' + value + '}']);
  // repr() of nested lists and dicts: document order, duplicate and index-like keys, quote choice, escapes, printability.
  const members = ['"a\'b"', '"a\\"b"', '"a\'\\"b"', '"\\\\"', '"\\t\\n\\r\\u0000\\u001f\\u007f"', '"\\u0085\\u00a0\\u00ad\\u00e9"',
    '"\\u2028\\u200b\\ufeff\\ue000"', '"\\ud800"', '"\\ud83d\\ude00"', '"\\u0378\\u061d\\u9ffd"', '"\\udb40\\udc01"', '12345678901234567890123',
    '-0', '1.50', '1e5', 'NaN', 'true', 'null', '[]', '{}', '"\u4e2d\u{1d7d7}"'];
  for (const member of members) {
    inputs.push(['str', '{"v":[' + member + ',' + member + ']}'], ['str', '{"v":{"k":' + member + ',' + (member.startsWith('"') ? member : '"m"') + ':1}}']);
  }
  for (const value of ['{"2":1,"1":2,"b":3,"1":4}', '{"10":[{"0":"x"}],"a":{"a":1,"a":2}}', '[[[["deep"]]], {"": ""}]', '{"__proto__":1}']) {
    inputs.push(['str', '{"v":' + value + '}']);
  }
  return inputs;
}

/** Records crossing what google-auth 2.63.1's constructors check before a credential is used. */
function constructorRecords(): object[] {
  const workload = '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/f';
  const records: object[] = [];
  for (const audience of [undefined, null, '', 0, 1, 'x', [], workload, '//iam.googleapis.com/locations/global/workforcePools/p',
    '//iam.googleapis.com/locations//workforcePools/p', '//iam.googleapis.com/locations/a\nb/workforcePools/', ' //iam.googleapis.com/locations/g/workforcePools/'])
    for (const project of [undefined, null, '', 'p', 0, 1, [], ['p']]) {
      records.push({ type: 'external_account', audience, workforce_pool_user_project: project, credential_source: { file: 'subject' } });
    }
  const sources = [undefined, null, 'x', {}, { file: 'subject' }, { file: '' }, { file: 0 }, { url: 'u' }, { url: '' }, { file: 'subject', url: 'u' },
    { file: 'subject', environment_id: null }, { certificate: {} }, { certificate: false }, { certificate: { use_default_certificate_config: true } },
    { certificate: { certificate_config_location: 'c', use_default_certificate_config: 1 } }, { file: 'subject', format: null },
    { file: 'subject', format: { type: 'json' } }, { executable: { command: 'c' } }, { executable: {} }, { executable: false },
    { executable: { command: 'c', timeout_millis: 1 } }, { executable: { command: 'c', timeout_millis: 'x' } }];
  for (const universe of [undefined, null, 'googleapis.com', 1]) for (const supplier of [undefined, null, false, 0, 'x']) {
    for (const credential_source of sources) records.push({ type: 'external_account', universe_domain: universe, subject_token_supplier: supplier, credential_source });
  }
  const expiries = [undefined, null, '', 0, 1, 1.5, true, [], ['x'], {}, 'x', '2030-01-01T00:00:00', '2030-01-01T00:00:00Z', '2030-01-01T00:00:00.5Z',
    '2030-01-01t00:00:00', '2030-01-01T00:00:00ZZ', '2030-01-01T00:00:00z', '2030-1-1T0:0:0', '2030-01- 1T00:00:00', ' 2030-01-01T00:00:00',
    '2030-01-01T24:00:00', '2030-01-01T23:60:00', '2030-01-01T23:59:60', '2030-01-01T23:59:61', '2030-01-01T23:59:62', '0000-01-01T00:00:00',
    '2030-02-29T00:00:00', '2032-02-29T00:00:00', '2100-02-29T00:00:00', '2000-02-29T00:00:00', '2030-04-31T00:00:00', '2030-13-01T00:00:00',
    '2030-00-01T00:00:00', '2030-01-00T00:00:00', '2030-01-01T00:00:00..5', '2030-01-01T00:00:00 ', '2030-01-01T00:00', '2030-01-01T1٥:00:00',
    '٢٠٣٠-01-01T00:00:00', '２０３０-01-01T00:00:00', '2030-01-२९T00:00:00', '2030-01-1𝟗T00:00:00', '2030-0١-01T00:00:00', '2030-01-01T00:00:0٩'];
  for (const keys of ['refresh_token', 'client_id', 'client_secret'].reduce<string[][]>((sets, key) => sets.flatMap((set) => [set, [...set, key]]), [[]])) {
    for (const expiry of expiries) {
      const user = { type: 'authorized_user', expiry, ...Object.fromEntries(keys.map((key) => [key, null])) };
      records.push(user);
      if (keys.length === 3) for (const url of [undefined, 1, 'x', 'a/b:generateAccessToken', ':generateAccessToken/b', 'a/:generateAccessToken']) {
        records.push({ type: 'impersonated_service_account', service_account_impersonation_url: url, source_credentials: user });
      }
    }
  }
  return records;
}

function represent(value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) return ['non-finite', String(value)];
  if (Array.isArray(value)) return ['array', value.map(represent)];
  const record = googleRecord(value);
  if (record !== undefined) return ['object', Object.entries(record)
    .sort(([a], [b]) => (a.codePointAt(0) ?? -1) - (b.codePointAt(0) ?? -1) || (a < b ? -1 : Number(a > b)))
    .map(([name, item]) => [name, represent(item)])];
  return ['scalar', Object.is(value, -0) ? 0 : value];
}

/** A `str` case whose `repr` holds a code point Unicode 13.0 had not assigned: its printability is the interpreter's own. */
function unicodeDependent([kind, raw]: Input): boolean {
  if (kind !== 'str') return false;
  const parsed = parsePythonJson(raw, new WeakMap()) as object;
  const sent = pythonJsonSent(parsed, Array.isArray(parsed) ? '0' : 'v');
  return typeof sent === 'object' && sent.dependent;
}

const python = (home: string, args: readonly string[]) => promisify(execFile)('/usr/bin/python3', ['-I', '-B', ...args], {
  env: { HOME: home, CODEX_HOME: join(home, '.codex'), PATH: '/usr/bin:/bin' }, maxBuffer: 4 * 1024 * 1024,
});
/** The Unicode version of the interpreter's `unicodedata`, which `str.isprintable` and so `repr` follow. */
const pythonUnicodeVersion = async (home: string) =>
  (await python(home, ['-c', 'import unicodedata; print(unicodedata.unidata_version)'])).stdout.trim();

function observe(input: Input): unknown {
  const [kind, raw] = input;
  try {
    if (kind === 'string') return [raw.length > 0 && [...raw].every(pythonIsSpace), pythonStrip(raw).text, pythonSplitlines(raw)];
    if (kind === 'properties') {
      const properties = parsePythonProperties(raw);
      return properties === undefined ? null : input[2].map(([section, key]) => properties(section, key) ?? null);
    }
    const parsed = parsePythonJson(raw, new WeakMap());
    if (kind === 'json') return represent(parsed);
    if (kind === 'str') {
      const sent = pythonJsonSent(parsed as object, Array.isArray(parsed) ? '0' : 'v');
      return sent === undefined || sent === 'untraced' ? null : sent.texts[0]!;
    }
    const record = googleRecord(parsed);
    if (record === undefined) return null;
    if (kind === 'account') {
      const selected = selectGoogleCredentialSource(record, input[2]);
      return selected === undefined || selected === 'rejected' ? null : represent(selected);
    }
    if (kind === 'constructor') return googleAccountAccepted(record) && selectGoogleCredentialSource(record, true) !== 'rejected';
    return googleExecutableTokenField(record, now) ?? null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

test('Python readers agree with the offline CPython differential', async (t) => {
  const home = await layers(t, {});
  const unicode = await pythonUnicodeVersion(home);
  const every = generated();
  const cases = unicode === CPYTHON_UNICODE_VERSION ? every : every.filter((input) => !unicodeDependent(input));
  if (cases.length < every.length) {
    t.diagnostic(`/usr/bin/python3's unicodedata is ${unicode}, not ${CPYTHON_UNICODE_VERSION}: ${every.length - cases.length} repr cases whose printability depends on it skipped`);
  }
  const path = join(home, 'manifest.json');
  await writeFile(path, JSON.stringify(cases));
  const script = fileURLToPath(new URL('./support/credentialPythonSemantics.py', import.meta.url));
  const { stdout } = await python(home, [script, path]);
  const expected: unknown[] = JSON.parse(stdout);
  assert.equal(expected.length, cases.length);
  const disagreements = cases.flatMap((input, index) => {
    const actual = observe(input);
    return JSON.stringify(actual) === JSON.stringify(expected[index]) ? [] : [{ input, actual, expected: expected[index] }];
  });
  const counts = Object.fromEntries(['string', 'json', 'properties', 'account', 'cache', 'constructor', 'str'].map((kind) =>
    [kind, cases.filter(([name]) => name === kind).length]));
  t.diagnostic(JSON.stringify(counts) + ', ' + disagreements.length + ' disagreements');
  assert.equal(disagreements.length, 0, JSON.stringify(disagreements.slice(0, 10), null, 2));
});

test("the printability tables equal CPython's str.isprintable at every non-ASCII code point", async (t) => {
  const home = await layers(t, {});
  const unicode = await pythonUnicodeVersion(home);
  if (unicode !== CPYTHON_UNICODE_VERSION) return t.skip(`/usr/bin/python3's unicodedata is ${unicode}; the tables are CPython's ${CPYTHON_UNICODE_VERSION}`);
  const script = fileURLToPath(new URL('./support/credentialPythonUnicode.py', import.meta.url));
  const { stdout } = await python(home, [script]);
  assert.deepEqual(JSON.parse(stdout), { unicode: CPYTHON_UNICODE_VERSION, printable: CPYTHON_PRINTABLE, nonprintable: CPYTHON_ASSIGNED_NONPRINTABLE });
});
