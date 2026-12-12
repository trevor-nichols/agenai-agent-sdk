// ------------------------------------------------------------------------------------------------
//                settingCredentials.test.ts - The settings OpenCode's own provider loaders read as credentials (item 6, round 21 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { OPENCODE_MIXED_MAPS } from '../src/node/configurationWalk.js';
import { OPENCODE_SETTING_CREDENTIAL_MAPS, OPENCODE_SETTING_CREDENTIALS } from '../src/node/settingCredentials.js';
import { openCodeBinaryVersion } from './support/binarySweep.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';
import { minifiedOccurrences } from './support/minifiedText.js';
import { installedOpenCode } from './support/signInVariables.js';

const CENSUS = JSON.parse(readFileSync(new URL('./support/settingCredentials.json', import.meta.url), 'utf8')) as Readonly<{
  opencode: string;
  loaders: Readonly<Record<string, number>>;
  resolver: Readonly<Record<string, readonly string[]>>;
  schema: readonly string[];
  reads: Readonly<Record<string, number>>;
  credential: Readonly<Record<string, string>>;
  mixed: Readonly<Record<string, string>>;
  ordinary: Readonly<Record<string, string>>;
  documented: Readonly<Record<string, string>>;
}>;

const SECRETS = { bearer: 'literal-bearer-token-0000', secret: 'literal-secret-access-0000', session: 'literal-session-token-0000',
  keyId: 'AKIALITERAL0000', nested: 'literal-nested-secret-00', routed: 'literal-routed-key-0000', vertex: 'v1' };
const ORDINARY = { region: 'eu-west-9-region0', token: 'generic-token-value-00', clientSecret: 'generic-client-secret-0' };
/** As written: Bedrock's own credential settings, OpenRouter's provider keys, and keys an openai-compatible provider passes on unread. */
const written = {
  provider: {
    'amazon-bedrock': { options: { bearerToken: SECRETS.bearer, accessKeyId: SECRETS.keyId, secretAccessKey: SECRETS.secret, sessionToken: SECRETS.session,
      region: ORDINARY.region }, models: { claude: { options: { credentials: { accessKeyId: SECRETS.keyId, secretAccessKey: SECRETS.nested } } } } },
    openrouter: { options: { api_keys: { anthropic: SECRETS.routed } } },
    'google-vertex': { options: { accessToken: SECRETS.vertex, project: 'my-project' } },
    gateway: { options: { baseURL: 'http://127.0.0.1:4/v1', token: ORDINARY.token, clientSecret: ORDINARY.clientSecret } },
  },
};
/** As OpenCode 2.2.5 reports it: every option verbatim under `settings`. */
const reported = { providers: Object.fromEntries(Object.entries(written.provider).map(([id, provider]) => [id, {
  settings: provider.options, ...('models' in provider ? { models: { claude: { settings: provider.models.claude.options } } } : {}) }])) };

test('every credential setting OpenCode\'s own loaders read is a secret at any length, spawned and attached, and keys they pass on '
  + 'unread stay ordinary', async () => {
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(reported), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  try {
    for (const mode of ['spawn', 'attach'] as const) {
      const guard = await openCodeGuardAfter(scene, mode);
      for (const [name, value] of Object.entries(SECRETS)) assert.equal(guard.redact(`invalid credential Bearer ${value}.`), 'invalid credential Bearer [REDACTED].', `${mode} ${name}`);
      for (const value of Object.values(ORDINARY)) assert.equal(guard.redact(`value ${value}`), `value ${value}`, mode);
      assert.deepEqual(guard.protection(), mode === 'spawn' ? { status: 'complete' } : { status: 'incomplete', reasons: ['ambient_credentials_untraced'] }, mode);
    }
  } finally {
    scene.dispose();
  }
});

test('Codex check 1: a provider\'s TLS key holding a certificate too gives its key block, the section the TLS stack extracts, never '
  + 'the whole setting: the certificate prints as it is (the PEM ruling)', async () => {
  const certificate = '-----BEGIN CERTIFICATE-----\nliteral-provider-cert-0000\n-----END CERTIFICATE-----';
  const key = '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\ntest-value-0000-provider-tls-key\n-----END RSA PRIVATE KEY-----';
  const scene = openCodeConfigurationScene({ env: { OPENCODE_CONFIG_CONTENT: '{}' },
    report: openCodeProjectReport({ providers: { corp: { settings: { tls: { key: `${certificate}\n${key}\n` } } } } }) });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(guard.redact(`<${key}>`), '<[REDACTED]>');
    assert.equal(guard.redact(`<${certificate}\n${key}\n>`), `<${certificate}\n[REDACTED]\n>`);
    assert.equal(guard.redact(certificate), certificate);
  } finally {
    scene.dispose();
  }
});

test('the provider protects exactly the census\'s credential settings', () => {
  const nested = Object.keys(CENSUS.credential).filter((field) => field !== 'credentials' && field !== 'api_keys');
  const census = [...nested, ...['accessKeyId', 'secretAccessKey', 'sessionToken'].map((field) => `credentials/${field}`), ...Object.keys(CENSUS.documented)];
  assert.deepEqual([...OPENCODE_SETTING_CREDENTIALS].sort(), census.sort());
  assert.deepEqual([...OPENCODE_SETTING_CREDENTIAL_MAPS], ['api_keys']);
});

/** A settings destructuring: a loader's `({ ... })` or `(id, { ... })`, or a helper's `let { ... } = settings`, naming `apiKey` or `baseURL`. */
const DESTRUCTURINGS = [/\(\{([^{}()]*\b(?:apiKey|baseURL)\b[^{}()]*)\}(?:=\{\})?\)=>/gu, /\([\w$]+,\{([^{}()]*\b(?:apiKey|baseURL)\b[^{}()]*)\}(?:=\{\})?\)=>/gu,
  /let\{([^{}()]*\b(?:apiKey|baseURL)\b[^{}()]*)\}=[\w$]+/gu];

/** What the binary's provider code says: every settings destructuring, the resolver's Bedrock and OpenRouter keys, its schema, the reads. */
function extracted(text: string) {
  const loaders: Record<string, number> = {};
  for (const match of DESTRUCTURINGS.flatMap((pattern) => [...text.matchAll(pattern)])) {
    const keys = match[1]!.split(',').map((entry) => entry.split(':')[0]!.trim()).filter((key) => key && !key.startsWith('...')).sort().join(',');
    loaders[keys] = (loaders[keys] ?? 0) + 1;
  }
  const list = (pattern: RegExp) => (JSON.parse(pattern.exec(text)?.[0] ?? '[]') as string[]);
  // The schema's fields, each wrapped in its optional helper, to the record's close; local names as 2.2.5's darwin-arm64 build has them.
  const [opened] = minifiedOccurrences(text, 'i({apiKey:ar(t),baseURL:ar(t),headers:ar(K(t,t)),extraBody:ar(K(t,ie)),useCompletionUrls:');
  const names = opened?.names ?? {};
  const closed = opened ? text.indexOf(`}),[${names.K}(${names.t},${names.ie})]),`, opened.end) : -1;
  const field = new RegExp(String.raw`(\w+):${names.ar?.replace(/\$/gu, '\\$')}\(`, 'gu');
  const schema = closed < 0 ? [] : [...new Set([...text.slice(opened!.start, closed).matchAll(field)].map((match) => match[1]!))].sort();
  return { loaders, resolver: { 'amazon-bedrock': list(/\["bearerToken",[^\]]*\]/u), openrouter: list(/\["appName","appUrl","api_keys"[^\]]*\]/u) }, schema,
    reads: Object.fromEntries(Object.keys(CENSUS.reads).map((read) => [read, minifiedOccurrences(text, read).length])) };
}

/** The keys the extraction finds that no census entry classifies. */
function unclassified(found: ReturnType<typeof extracted>): readonly string[] {
  const keys = new Set([...Object.keys(found.loaders).flatMap((keys) => keys.split(',')), ...Object.values(found.resolver).flat(), ...found.schema]);
  return [...keys].filter((key) => !(key in CENSUS.credential) && !(key in CENSUS.mixed) && !(key in CENSUS.ordinary)).sort();
}

/** OpenAI's helper as 2.2.5 ships it: its loaders map their settings through it, with no destructuring of their own. */
const OPENAI_HELPER = 'x=({apiKey:e,baseURL:n,body:o,headers:a,organization:g,project:d,queryParams:f,...c}={})=>{let O={...g===void 0?{}:'
  + '{"OpenAI-Organization":g}};return{apiKey:e,baseURL:n,headers:O,queryParams:f}},yTe=(e,n)=>L4(x(n)).responses(e)';

test('the drift check reads a helper a loader maps its settings through: a key added to OpenAI\'s helper is unclassified', () => {
  assert.deepEqual(unclassified(extracted(OPENAI_HELPER)), []);
  assert.deepEqual(unclassified(extracted(OPENAI_HELPER.replace('headers:a,', 'headers:a,secretKey:s,'))), ['secretKey']);
  assert.deepEqual(unclassified(extracted('R=(e)=>{let{apiKey:o,apiVersion:r,resourceName:s,sasToken:x,baseURL:t,...n}=e;return n}')), ['sasToken']);
});

test('every map the census judges entry by entry is one the provider walks as a mixed map', () => {
  assert.deepEqual(Object.keys(CENSUS.mixed).filter((key) => !Object.hasOwn(OPENCODE_MIXED_MAPS, key)), []);
});

const binary = installedOpenCode();
test('the installed OpenCode\'s provider code reads no setting the census does not classify, and the recorded release what it recorded',
  { skip: binary === undefined && 'no installed OpenCode named by AGEN_AI_OPENCODE_BINARY (a copy outside the real home)', timeout: 60_000 }, () => {
    const found = extracted(readFileSync(binary!).toString('latin1'));
    assert.ok(Object.keys(found.loaders).some((keys) => keys.split(',').includes('apiKey')), 'the extraction finds the provider loaders');
    assert.deepEqual(unclassified(found), []);
    const version = openCodeBinaryVersion(readFileSync(binary!).toString('latin1'));
    if (version === CENSUS.opencode) assert.deepEqual(found, { loaders: CENSUS.loaders, resolver: CENSUS.resolver, schema: CENSUS.schema, reads: CENSUS.reads });
  });
