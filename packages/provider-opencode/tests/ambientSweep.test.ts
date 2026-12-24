// ------------------------------------------------------------------------------------------------
//                ambientSweep.test.ts - Every variable, path and field the binary reads, swept mechanically and classified (item 6, round 25)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { openCodeBinaryBuild, openCodeBinaryVersion, sweepOpenCodeBinary } from './support/binarySweep.js';
import { openCodeConfigurationScene, openCodeGuardAfter } from './support/configurationScene.js';
import { installedOpenCode } from './support/signInVariables.js';

/** An item's class, reason, how often each recorded build's shapes find it, its first occurrence, and a store's full paths. */
type Entry = readonly [string, string, Readonly<Record<string, number>>, string, (readonly string[])?];
type Kind = 'variables' | 'paths' | 'fields' | 'traced';
type Items = Readonly<Record<Kind, Readonly<Record<string, Entry>>>>;
const CENSUS = JSON.parse(readFileSync(new URL('./support/ambientSweep.json', import.meta.url), 'utf8')) as Readonly<{
  opencode: string;
  builds: readonly string[];
  classes: Readonly<Record<string, string>>;
  reasons: Readonly<Record<string, string>>;
  /** A later release's items its drift checks found, recorded beside the recorded release's. */
  later: Readonly<Record<string, Partial<Items> & Readonly<{ source: string }>>>;
} & Items>;
const KINDS: readonly Kind[] = ['variables', 'paths', 'fields', 'traced'];
const SWEPT: readonly Exclude<Kind, 'traced'>[] = ['variables', 'paths', 'fields'];
/** Every release's entries of a kind. */
const entries = (kind: Kind) => [CENSUS[kind], ...Object.values(CENSUS.later).map((release) => release[kind] ?? {})].flatMap((items) => Object.entries(items));
/** What the census classifies for a binary reporting `version`: the recorded release's items, and that release's if recorded beside them. */
const known = (kind: Kind, version: string | undefined) => ({ ...CENSUS[kind], ...(version === undefined ? {} : CENSUS.later[version]?.[kind]) });
// One value per name, even when several releases introduce the same variable relative to the recorded release.
const of = (kind: Kind, reason: string) => [...new Set(entries(kind).filter(([, [, why]]) => why === reason).map(([item]) => item))];

/** The classes each reason may carry: a credential reason names the route that learns it, or the decision it waits on. */
const CLASS_OF: Readonly<Record<string, string>> = {
  catalog: 'credential-variable', documented: 'credential-variable', library: 'credential-variable', 'library-prefix': 'credential-variable',
  'library-headers': 'credential-variable', 'library-proxy': 'credential-variable', 'library-file': 'credential-store', 'library-handoff': 'credential-store',
  'store-location': 'credential-store',
  'npm-environment': 'credential-store', 'aws-store': 'credential-store', 'google-store': 'credential-store', 'npm-store': 'credential-store',
  'opencode-store': 'credential-store', 'claude-store': 'credential-store', 'kubernetes-store': 'credential-store', 'saved-accounts': 'credential-store',
  'aws-field': 'credential-store', 'google-field': 'credential-store', 'oauth-response': 'credential-store', 'azure-cli': 'credential-store',
  'copilot-auto': 'credential-store', 'google-assertion': 'credential-store', 'opencode-handoff': 'credential-variable',
};

test('every swept or traced item has a class and a reason the census defines, a credential reason only its credential class, a count in '
  + 'a recorded build, and evidence', () => {
  for (const kind of KINDS) {
    for (const [item, [cls, reason, counts, evidence]] of entries(kind)) {
      assert.ok(Object.hasOwn(CENSUS.classes, cls) && Object.hasOwn(CENSUS.reasons, reason), `${kind} ${item}`);
      assert.equal(CLASS_OF[reason] ?? cls, cls, `${kind} ${item}: ${reason}`);
      assert.ok(!cls.startsWith('credential') || CLASS_OF[reason] !== undefined, `${kind} ${item}: a credential with no route`);
      assert.ok(Object.keys(counts).length > 0 && Object.entries(counts).every(([build, count]) => CENSUS.builds.includes(build) && count > 0), `${kind} ${item}`);
      assert.ok(evidence.length > 0, `${kind} ${item}`);
    }
  }
});

test('the sweep finds each read shape: direct, indexed, constant, walked and selector reads, prefixes, built and credential-named names, '
  + 'joined, templated, concatenated and absolute paths, and credential-file fields', () => {
  const text = '// @bun\nvar b="CONST_NAME",l=["WALK_ONE","WALK_TWO"],g={};g.MEMBER="MEMBER_NAME";process.env.DIRECT_NAME;process.env["INDEXED_NAME"];'
    + 'process.env[b];process.env[g.MEMBER];l.some((P)=>process.env[P]);x={environmentVariableSelector:(e)=>e[b],configFileSelector:(e)=>e.ignored};'
    + 'Object.entries(this.env).filter(([k])=>/^pre_fix_/i.test(k));`BUILT_${signal}_HEADERS`;"CORP_SECRET_TOKEN";["LIST_ONE","LIST_TWO","LIST_THREE"];'
    + '"CORP_SOCKET_TOKENS_PATH";q=["SPREAD_ONE","SPREAD_TWO"];["SPREADING_ONE",...q,"SPREADING_TWO","SPREADING_THREE"];'
    + 'X.join(home,".corp","creds.json");ne(oe(),".foo","bar",`${r}.json`);let v="certs.json";R.join(e,v);`${dir}/.corprc`;e+"/.corpconfig";'
    + 'Xe(_,`.corp${w}.json`);"/etc/corp.conf";r.cert_configs.key_path;o.get("output_file");';
  const { found } = sweepOpenCodeBinary(text);
  assert.deepEqual(Object.keys(found.variables).sort(), ['BUILT_*_HEADERS', 'CONST_NAME', 'CORP_SECRET_TOKEN', 'CORP_SOCKET_TOKENS_PATH', 'DIRECT_NAME',
    'INDEXED_NAME', 'LIST_ONE', 'LIST_THREE', 'LIST_TWO', 'MEMBER_NAME', 'SPREADING_ONE', 'SPREADING_THREE', 'SPREADING_TWO', 'SPREAD_ONE', 'SPREAD_TWO',
    'WALK_ONE', 'WALK_TWO', 'pre_fix_*']);
  assert.deepEqual(Object.keys(found.paths).sort(), ['*/.corp*.json', '*/.corp/creds.json', '*/.corpconfig', '*/.corprc', '*/.foo/bar/*.json', '*/certs.json',
    '/.corpconfig', '/etc/corp.conf']);
  assert.deepEqual(Object.keys(found.fields).sort(), ['cert_configs', 'key_path', 'output_file']);
  assert.equal(openCodeBinaryVersion('var Hn="9.8.7",Kl="latest",X0="cli"'), '9.8.7');
});

test('the sweep reads the environment through any receiver: optional chains, globalThis, Bun, import.meta, another object\'s env, '
  + 'destructured and aliased', () => {
  const text = '// @bun\nglobalThis.process?.env.GLOBAL_NAME;process?.env?.["CHAINED_NAME"];Bun.env.BUN_NAME;import.meta.env.META_NAME;'
    + 'e.options?.env.OPTION_NAME;e.env.lowercase;const{env:q}=process;q.DESTRUCTURED_ALIAS;const{cwd:c,env}=globalThis.process;env.BARE_NAME;'
    + 'const{FIRST_NAME:a,SECOND_NAME="x",...rest}=process.env;w=typeof process<"u"?process.env:{};w.TERNARY_NAME;"IN_NAME" in t.env;';
  assert.deepEqual(Object.keys(sweepOpenCodeBinary(text).found.variables).sort(), ['BARE_NAME', 'BUN_NAME', 'CHAINED_NAME', 'DESTRUCTURED_ALIAS',
    'FIRST_NAME', 'GLOBAL_NAME', 'IN_NAME', 'META_NAME', 'OPTION_NAME', 'SECOND_NAME', 'TERNARY_NAME']);
});

const binary = installedOpenCode() ?? process.env.AGEN_AI_OPENCODE_SWEEP_BINARY;
test('the installed OpenCode reads no variable, path or field the census does not classify, and a recorded build of the recorded release '
  + 'what was recorded', {
  skip: binary === undefined && 'no OpenCode binary named by AGEN_AI_OPENCODE_BINARY or AGEN_AI_OPENCODE_SWEEP_BINARY (a copy outside the real home)',
  timeout: 120_000 }, () => {
  const bytes = readFileSync(binary!);
  const text = bytes.toString('latin1');
  const { found } = sweepOpenCodeBinary(text);
  const version = openCodeBinaryVersion(text);
  for (const kind of SWEPT) assert.deepEqual(Object.keys(found[kind]).filter((item) => !Object.hasOwn(known(kind, version), item)), [], `unclassified ${kind}`);
  const build = openCodeBinaryBuild(bytes);
  if (version !== CENSUS.opencode || build === undefined || !CENSUS.builds.includes(build)) return;
  for (const kind of SWEPT) {
    const recorded: [string, number][] = Object.entries(CENSUS[kind]).flatMap(([item, [, , counts]]): [string, number][] => {
      const count = counts[build];
      return count === undefined ? [] : [[item, count]];
    });
    assert.deepEqual(found[kind], Object.fromEntries(recorded), `${build} ${kind} counts`);
  }
});

test('review 28 B P1-3: every credential store names each store it covers by its full path, so a pattern hides none (`*/service.json` is two)', () => {
  for (const kind of ['paths', 'traced'] as const) {
    for (const [item, [cls, , , , stores]] of entries(kind)) {
      if (cls !== 'credential-store') continue;
      assert.ok(Array.isArray(stores) && stores.length > 0 && stores.every((store) => typeof store === 'string' && store.length > 0), `${kind} ${item}`);
    }
  }
  assert.deepEqual(CENSUS.paths['*/service.json']?.[4], ['$XDG_STATE_HOME|$HOME/.local/state/opencode/service.json',
    '$XDG_CONFIG_HOME|$HOME/.config/opencode/service.json', '$XDG_STATE_HOME|$HOME/.local/state/opencode/service.json.pty-handoff']);
  // Review 29 B: the PTY restart handoff, a file beside the service record and the variable that carries it (its ticket).
  assert.deepEqual(CENSUS.variables.OPENCODE_PTY_HANDOFF?.slice(0, 2), ['credential-variable', 'opencode-handoff']);
});

test('a later release\'s items, recorded beside the recorded release\'s, classify only a binary reporting that release', () => {
  for (const [release, items] of Object.entries(CENSUS.later)) {
    assert.notEqual(release, CENSUS.opencode);
    for (const kind of KINDS) {
      for (const item of Object.keys(items[kind] ?? {}).filter((name) => !Object.hasOwn(CENSUS[kind], name))) {
        assert.equal(Object.hasOwn(known(kind, release), item), true, `${release} ${kind} ${item}`);
        for (const other of [CENSUS.opencode, '0.0.0', undefined]) assert.equal(Object.hasOwn(known(kind, other), item), false, `${other} ${kind} ${item}`);
      }
    }
  }
  assert.deepEqual(['COPILOT_GITHUB_TOKEN', 'ARK_API_KEY', 'BYTEPLUS_API_KEY'].map((name) => CENSUS.later['2.4.2']?.variables?.[name]?.slice(0, 2)),
    [['credential-variable', 'catalog'], ['credential-variable', 'documented'], ['credential-variable', 'documented']]);
  const variables = CENSUS.later['2.6.7']?.variables;
  assert.ok(variables);
  for (const name of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPGRAM_API_KEY']) {
    assert.deepEqual(variables[name]?.slice(0, 2), ['credential-variable', 'documented'], name);
  }
  assert.deepEqual(variables.OSC7577_TOKEN?.slice(0, 2), ['credential-variable', 'library']);
  for (const name of ['BIFROST_API_KEY', 'KONG_API_KEY', 'LITELLM_API_KEY', 'LITELLM_PROXY_API_KEY', 'PORTKEY_API_KEY', 'PERPLEXITY_API_KEY']) {
    assert.deepEqual(variables[name]?.slice(0, 2), ['credential-variable', 'catalog'], name);
  }
  assert.deepEqual(CENSUS.later['2.6.7']?.fields?.subject_token?.slice(0, 2), ['credential-store', 'google-assertion']);
});

const value = (name: string) => `test-value-0000-${name.toLowerCase().replace(/[^a-z0-9]/gu, '-')}`;
const hidden = (guard: { redact: (text: string) => string }, secret: string) => guard.redact(`<${secret}>`) === '<[REDACTED]>';
const concrete = (name: string) => name.replace('*', 'EXAMPLE');

test('every credential variable the census finds is learned by the route its reason names: a library\'s at the floor, OpenCode\'s own '
  + 'documented ones at any length, its catalog\'s once the catalog names them', async () => {
  const library = [...of('variables', 'library'), ...of('variables', 'library-prefix').map(concrete)];
  const files = of('variables', 'library-file').filter((name) => !name.includes('*'));
  const handoffs = of('variables', 'library-handoff');
  const handoff = (name: string) => ({ accessToken: value(`${name}-access`), gatewayToken: value(`${name}-gateway`), claimAuth: value(`${name}-claim`),
    ptyAuth: value(`${name}-pty`), rvAuth: value(`${name}-rv`) });
  const proxies = of('variables', 'library-proxy');
  // Each documented variable its own short value: any length, so one under the floor is still learned.
  const documented = of('variables', 'documented');
  const short = (index: number) => `d${String(index).padStart(4, '0')}`;
  const env = {
    OPENCODE_CONFIG_CONTENT: '{}',
    ...Object.fromEntries(library.map((name) => [name, value(name)])),
    ...Object.fromEntries(files.map((name) => [name, `${name}.txt`])),
    ...Object.fromEntries(handoffs.map((name) => [name, `${name}.json`])),
    ...Object.fromEntries(proxies.map((name) => [name, `http://user:${value(name)}@proxy.example:8080`])),
    ...Object.fromEntries(documented.map((name, index) => [name, short(index)])),
    ...Object.fromEntries(of('variables', 'catalog').map((name) => [name, value(name)])),
    ...Object.fromEntries(of('variables', 'library-headers').filter((name) => name.startsWith('OTEL') && !name.includes('*'))
      .map((name) => [name, `authorization=Bearer%20${value(name)},content-type=application/json`])),
    ANTHROPIC_CUSTOM_HEADERS: `X-Api-Key: ${value('custom-header')}\nContent-Type: application/json`,
  };
  const fileContents = (name: string) => name === 'CLAUDE_CODE_HOST_CREDS_FILE'
    ? JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: value(`file-${name}`) }, pid: process.pid, procStart: 1 })
    : value(`file-${name}`);
  const scene = openCodeConfigurationScene({ env, files: { ...Object.fromEntries(files.map((name) => [`proj/${name}.txt`, fileContents(name)])),
    ...Object.fromEntries(handoffs.map((name) => [`proj/${name}.json`, JSON.stringify(handoff(name))])) } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    documented.forEach((name, index) => assert.equal(hidden(guard, short(index)), true, `${name}: any length before catalog discovery`));
    for (const name of library) assert.equal(hidden(guard, value(name)), true, name);
    const catalog = of('variables', 'catalog');
    await guard.observeIntegrations({ data: [{ id: 'sweep', name: 'Sweep', methods: [{ type: 'env', names: catalog }], connections: [] }] });
    for (const name of [...library, ...proxies, ...catalog]) assert.equal(hidden(guard, value(name)), true, name);
    for (const name of files) assert.equal(hidden(guard, value(`file-${name}`)), true, name);
    for (const name of handoffs) for (const token of Object.values(handoff(name))) assert.equal(hidden(guard, token), true, `${name} ${token}`);
    for (const name of of('variables', 'library-headers').filter((header) => header.startsWith('OTEL') && !header.includes('*'))) {
      assert.equal(hidden(guard, value(name)), true, name);
    }
    assert.equal(hidden(guard, value('custom-header')), true);
    assert.equal(guard.redact('application/json, proxy.example'), 'application/json, proxy.example');
  } finally {
    scene.dispose();
  }
  const floor = openCodeConfigurationScene({ env: { OPENCODE_CONFIG_CONTENT: '{}', ...Object.fromEntries(library.map((name) => [name, 'shortv'])) } });
  try {
    assert.equal((await openCodeGuardAfter(floor, 'spawn')).redact('shortv'), 'shortv', 'a library\'s variable is learned at the floor');
  } finally {
    floor.dispose();
  }
});

test('Google Distributed Cloud v1 service accounts use a name instead of client_email and sign with their private key', async () => {
  const privateKey = '-----BEGIN PRIVATE KEY-----\ntest-value-0000-gdch-key\n-----END PRIVATE KEY-----\n';
  const account = { type: 'gdch_service_account', format_version: '1', project: 123456789, name: 'service-name',
    private_key_id: 'public-key-id', private_key: privateKey, token_uri: 'https://token.example.test', ca_cert_path: 'public-ca.pem' };
  const file = JSON.stringify(account);
  const scene = openCodeConfigurationScene({
    env: { OPENCODE_CONFIG_CONTENT: '{}', GOOGLE_APPLICATION_CREDENTIALS: 'gdch.json', CLOUDSDK_CONFIG: '~/alternate' },
    files: {
      'proj/gdch.json': file,
      'proj/public-ca.pem': 'public-certificate',
      'home/alternate/application_default_credentials.json': JSON.stringify({ ...account, format_version: '2', client_email: 'user@example.test', private_key: 'unsupported-format' }),
      'home/.config/gcloud/application_default_credentials.json': JSON.stringify({ ...account, name: '', private_key: 'missing-identity' }),
    },
  });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(hidden(guard, privateKey.trim()), true);
    assert.equal(guard.redact(file), JSON.stringify({ ...account, private_key: '[REDACTED]' }));
    const ordinary = 'public-certificate unsupported-format missing-identity';
    assert.equal(guard.redact(ordinary), ordinary);
  } finally {
    scene.dispose();
  }
});

test('OpenCode\'s saved accounts, the last store with no file reader, and the sign-in responses it keeps there are learned from its '
  + 'own report of them (GET /api/credential, A4)', () => {
  const saved = KINDS.flatMap((kind) => [...of(kind, 'saved-accounts'), ...of(kind, 'oauth-response')].map((item) => `${kind} ${item}`));
  assert.deepEqual(saved.sort(), ['fields access_token', 'fields api_key', 'fields authorization_code', 'fields session_ingress_token',
    'paths */opencode-next.db', 'paths message/opencode-next.db', 'traced */opencode/opencode.db*']);
  assert.deepEqual(CENSUS.later['2.6.7']?.paths?.['message/opencode-next.db']?.[4], CENSUS.paths['*/opencode-next.db']?.[4]);
  assert.match(CENSUS.reasons['saved-accounts']!, /GET \/api\/credential.*savedAccounts\.ts/u);
});
