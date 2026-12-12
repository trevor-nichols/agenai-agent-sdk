import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { openCodeConfigurationScene, openCodeProjectReport } from './support/configurationScene.js';
import { credentialToolEchoes, readCredentialToolEchoes } from './support/credentialToolEcho.js';
import { createOpenCodeHarness, ofType, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, runOpenCodeTurn } from './support/harness.js';
import { formValue } from './support/oauthSpellings.js';
import { expectFreshToolResults, masked, mcpBasic, remoteMcp, writeSceneFiles } from './support/processCredentialScene.js';

const visible = (value: string) => [value, value] as const;
const keyPrefix = 'fixture-literal-prefix-for-file-composed-provider-key-0000000000000000-';

for (const [description, template, tokenFile, combined] of [
  ['keeps a later escape after a path containing //', 'test-value-0000-j\\u0073onc-file', undefined, 'test-value-0000-jsonc-file'],
  ['masks a token file beside the assembled key', keyPrefix + '{file:./fixtures/token}', 'test-value-0000-file-component',
    keyPrefix + 'test-value-0000-file-component'],
  ['keeps shell-default-looking file contents opaque', '{file:./fixtures/token}',
    'test-value-0000-${CHANNEL:-ordinary-release-channel}-opaque', 'test-value-0000-${CHANNEL:-ordinary-release-channel}-opaque'],
] as const) {
  test(`a configuration with an unquoted file substitution ${description}`, async () => {
    const ordinary = 'ordinary-release-channel';
    const reported = { snapshots: false, providers: { fixture: { settings: { apiKey: combined, label: ordinary } } } };
    const source = JSON.stringify(reported).replace('"snapshots":false', '"snapshots":{file:./fixtures//boolean}')
      .replace(combined, () => template);
    const scene = openCodeConfigurationScene({ written: reported, report: openCodeProjectReport(reported),
      env: { OPENCODE_CONFIG_CONTENT: '{}' }, files: { 'proj/fixtures/boolean': 'false',
        ...(tokenFile === undefined ? {} : { 'proj/fixtures/token': tokenFile }) } });
    writeSceneFiles(scene, { 'proj/opencode.json': source });
    await expectFreshToolResults(scene, [[source, tokenFile === undefined ? source.replace(template, masked) : source],
      [combined, masked], ...(tokenFile === undefined || tokenFile === combined ? [] : [[tokenFile, masked] as const]), visible(ordinary)]);
  });
}

for (const [description, lineEnding, expandBoolean] of [
  ['after a CR-only line comment', '\r', false],
  ['when the written document needs substitution before parsing', '\n', true],
] as const) {
  test(`a fresh tool masks the authored credential spelling ${description}`, async () => {
    const token = 'test-value-0000-jsonc-comment';
    const escaped = token.replace('jsonc', 'j\\u0073onc');
    const ordinary = 'ordinary JSONC label';
    const reported = { snapshots: false, providers: { fixture: { settings: { apiKey: token, label: ordinary } } } };
    let source = JSON.stringify(reported, null, 2).replace('{\n', '{\n  // Fixture configuration\n').replace(token, escaped);
    if (expandBoolean) source = source.replace('"snapshots": false', '"snapshots": {env:ENABLE_SNAPSHOTS}');
    source = source.replaceAll('\n', lineEnding);
    const scene = openCodeConfigurationScene({ written: reported, report: openCodeProjectReport(reported),
      env: { ENABLE_SNAPSHOTS: 'false', OPENCODE_CONFIG_CONTENT: '{}' } });
    writeSceneFiles(scene, { 'proj/opencode.json': source });
    await expectFreshToolResults(scene, [[source, source.replace(escaped, masked)], [token, masked], visible(ordinary)]);
  });
}

const releaseMode = 'ordinary-release-mode';
const clientId = 'fixture-release-client';
const wrongClientId = 'fixture-wrong-client';
const literalSecret = 'test-value-0000-{env:RELEASE_MODE}+/%&=';
const escapedSecret = literalSecret.replace('{', '\\u007b');

function escapedReferenceScene(site: 'escaped' | 'substituted' | 'shadowed', adjacentUnresolved = false) {
  const sibling = 'test-value-0000-effective-sibling-key';
  const client = (id: string) => remoteMcp({ client_id: id, client_secret: literalSecret, scope: 'ordinary fixture scope' });
  const configuration = (apiKey: string) => ({
    mcp: { servers: { fixture: client(clientId), ...(adjacentUnresolved ? { unresolved: client(wrongClientId) } : {}) } },
    ...(site === 'escaped' ? {} : { providers: { fixture: { settings: { apiKey } } } }),
  });
  const written = configuration('{env:RELEASE_MODE}');
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(configuration(site === 'shadowed' ? sibling : releaseMode)),
    env: { RELEASE_MODE: releaseMode, OPENCODE_CONFIG_CONTENT: '{}' } });
  const source = JSON.stringify(written).replace(literalSecret, escapedSecret);
  writeSceneFiles(scene, { 'proj/opencode.json': site === 'shadowed'
    ? source.replace('"apiKey":"{env:RELEASE_MODE}"', `"apiKey":"{env:RELEASE_MODE}","apiKey":"${sibling}"`)
    : source });
  return scene;
}

for (const mode of ['launch', 'attach'] as const) {
  test(`a path-bearing ${mode} protects both OAuth encodings of a static secret with an escaped brace`, async () => {
    const cases = [
      [literalSecret, masked], [escapedSecret, masked], [`client_secret=${formValue(literalSecret)}`, `client_secret=${masked}`],
      [mcpBasic(clientId, literalSecret), `Basic ${masked}`], visible(mcpBasic(wrongClientId, literalSecret)),
      visible('ordinary fixture scope'),
    ] as const;
    const scene = escapedReferenceScene('escaped', mode === 'attach');
    if (mode === 'launch') {
      await expectFreshToolResults(scene, cases);
      return;
    }
    try {
      assert.ok(Array.isArray(scene.report));
      const harness = await createOpenCodeAttachHarness({ version: '2.4.3', config: scene.report,
        events: [credentialToolEchoes(cases.map(([input]) => [input]))] });
      try {
        assert.deepEqual(await readCredentialToolEchoes(harness), cases.map(([, expected]) => expected));
      } finally {
        await harness.dispose();
      }
    } finally {
      scene.dispose();
    }
  });
}

for (const site of ['escaped', 'substituted', 'shadowed'] as const) {
  test(`first-turn text treats release mode according to its ${site} occurrence`, async () => {
    const scene = escapedReferenceScene(site);
    const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_release_mode', ordinal: 0 };
    const output = `Mode: ${releaseMode}. Ready.`;
    try {
      assert.ok(Array.isArray(scene.report));
      const harness = await createOpenCodeHarness({ version: '2.4.3', config: scene.report, events: [openCodeSyntheticTurn([
        { event: { type: 'session.text.started', data: message } },
        { event: { type: 'session.text.delta', data: { ...message, delta: output } } },
        { event: { type: 'session.text.ended', data: { ...message, text: output } } },
      ])] }, { driverConfiguration: { credentials: 'harness-login', env: scene.env } });
      try {
        const events = await runOpenCodeTurn(await harness.createSession(undefined, scene.project), openCodeTurn('Show the release mode'));
        const text = ofType(events, 'content.delta').map(({ payload }) => payload.delta).join('');
        assert.equal(text, `Mode: ${site === 'substituted' ? masked : releaseMode}. Ready.`);
      } finally {
        await harness.dispose();
      }
    } finally {
      scene.dispose();
    }
  });
}

test('an attached provider reply protects a whole key before configuration answers', async () => {
  const key = 'test-value-0000-$SUFFIX';
  const markerKey = '{env:INNER}CHANNELSUFFIX';
  const ordinary = 'ordinary-release-label';
  let configurationRequested = false;
  const harness = await createOpenCodeAttachHarness({
    providers: { data: [{ id: 'fixture', activation: 'enabled', settings: { apiKey: key, authToken: markerKey, label: ordinary } }] },
    events: [credentialToolEchoes([[key], [markerKey], ['CHANNELSUFFIX'], [ordinary]])],
  }, {
    options: { limits: { requestTimeoutMs: 750 }, async fetch(url, init) {
      if (new URL(String(url)).pathname !== '/api/config') return globalThis.fetch(url, init);
      configurationRequested = true;
      await new Promise<void>((resolve) => init?.signal?.addEventListener('abort', () => resolve(), { once: true }));
      return new Response(null, { status: 503 });
    } },
  });
  try {
    assert.deepEqual(await readCredentialToolEchoes(harness), [masked, masked, masked, ordinary]);
    assert.equal(configurationRequested, true);
  } finally {
    await harness.dispose();
  }
});

for (const [kind, prefix, resolved, separator] of [
  ['padded literal', ' \t https://fixture.invalid/mcp', ' \t https://fixture.invalid/mcp', '?'],
  ['substituted prefix', '{env:FIXTURE_ENDPOINT}', 'https://fixture.invalid/mcp', '?'],
  ['substituted prefix with its own query', '{env:FIXTURE_ENDPOINT}', 'https://fixture.invalid/mcp?route=ordinary', '&'],
] as const) {
  test(`a ${kind} protects the JSON spelling of a URL query credential`, async () => {
    const token = 'test-value-0000-url%2Fquery';
    const ordinary = 'ordinary-query-label';
    const config = (start: string) => ({ mcp: { servers: { fixture: {
      type: 'remote', url: `${start}${separator}token=${token}&label=${ordinary}`,
    } } } });
    const scene = openCodeConfigurationScene({ written: config(prefix), report: openCodeProjectReport(config(resolved)),
      env: { FIXTURE_ENDPOINT: resolved, OPENCODE_CONFIG_CONTENT: '{}' } });
    const escaped = token.replace('test', 't\\u0065st');
    const source = JSON.stringify(config(prefix)).replace(token, escaped);
    writeSceneFiles(scene, { 'proj/opencode.json': source });
    await expectFreshToolResults(scene, [[token.replace('%2F', '/'), masked], [escaped, masked], visible(ordinary)]);
  });
}

test('the evaluated query literal keeps its spelling when a second substitution repeats it in a fragment', async () => {
  const token = 'test-value-0000-token%2Fquery';
  const escaped = token.replace('test', 't\\u0065st');
  const base = 'https://fixture.invalid/mcp?route=public';
  const tail = `ok#fragment&token=${token}&label=end`;
  const config = (prefix: string, suffix: string) => ({ mcp: { servers: { fixture: {
    type: 'remote', url: `${prefix}&token=${token}&label=${suffix}`,
  } } } });
  const written = config('{env:BASE_URL}', '{env:TAIL}');
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(config(base, tail)),
    env: { BASE_URL: base, TAIL: tail, OPENCODE_CONFIG_CONTENT: '{}' } });
  const source = JSON.stringify(written).replace(token, escaped);
  writeSceneFiles(scene, { 'proj/opencode.json': source });
  await expectFreshToolResults(scene, [[source, source.replace(escaped, masked)], [escaped, masked],
    [token, masked], ['test-value-0000-token/query', masked], visible('ok'), visible('public')]);
});

test('a pathless attach pairs effective OAuth members and protects the independently encoded secret', async () => {
  const id = 'fixture-{env:INNER}';
  const adjacentID = 'fixture-adjacent';
  const secret = 'test-value-0000-first-café+/%&=';
  const adjacent = 'test-value-0000-second-café+/%&=';
  const unregistered = 'test-value-0000-missing-id+/%&=';
  const scope = 'fixture ordinary scope';
  const client = (client_id: string, client_secret: string) => remoteMcp({ client_id, client_secret, scope });
  const form = (value: string) => `client_secret=${formValue(value)}`;
  const probes = [secret, form(secret), mcpBasic(id, secret), form(adjacent), mcpBasic(adjacentID, adjacent),
    mcpBasic(adjacentID, secret), mcpBasic(id, adjacent), form(unregistered), scope];
  const harness = await createOpenCodeAttachHarness({ version: '2.4.3', config: [{ type: 'document', info: {
    mcp: { servers: { fixture: client(id, secret), adjacent: client(adjacentID, adjacent), unregistered: client('', unregistered) } },
  } }], events: [credentialToolEchoes(probes.map((value) => [value]))] });
  try {
    assert.deepEqual(await readCredentialToolEchoes(harness), [masked, `client_secret=${masked}`, `Basic ${masked}`,
      `client_secret=${masked}`, `Basic ${masked}`, ...probes.slice(5)]);
  } finally {
    await harness.dispose();
  }
});

test('a report classifies an effective map name containing reference bytes and leaves the inline canary visible', async () => {
  const key = 'test-value-0000-effective/name';
  const canary = 'release-channel-canary';
  const effectiveName = 'API_TOKEN_{env:SUFFIX}';
  const config = (name: string) => ({ mcp: { servers: { fixture: {
    type: 'local', command: ['fixture-mcp'], environment: { [name]: key },
  } } } });
  const inline = (name: string) => ({ formatter: { fixture: { command: ['fixture-format'],
    environment: { [name]: canary } } } });
  const scene = openCodeConfigurationScene({ written: config('{env:FIELD_NAME}'),
    report: (root) => [...openCodeProjectReport(config(effectiveName))(root), { type: 'document', info: inline('NODE_ENV') }],
    env: { FIELD_NAME: effectiveName, MAP_KEY_NAME: 'NODE_ENV', OPENCODE_CONFIG_CONTENT: JSON.stringify(inline('{env:MAP_KEY_NAME}')) } });
  const escaped = key.replace('/', '\\u002f');
  writeSceneFiles(scene, { 'proj/opencode.json': JSON.stringify(config('{env:FIELD_NAME}')).replace(key, escaped) });
  await expectFreshToolResults(scene, [[key, masked], [escaped, masked], visible(canary)]);
});

for (const location of ['provider api', 'provider options precedence', 'model provider api'] as const) {
  test(`a migrated ${location} keeps the selected query token raw`, async () => {
    const token = 'test-value-0000-long-opaque-prefix-${CHANNEL_LABEL:-ordinary-channel}';
    const losing = 'test-value-0000-losing-endpoint';
    const label = 'ordinary-query-label';
    const url = (value: string) => `https://fixture.invalid/mcp?token=${value}&label=${label}`;
    const selected = url('{env:ROUTE_VALUE}');
    const authored = location === 'model provider api'
      ? { models: { fixture: { provider: { api: selected }, options: { baseURL: url(losing) } } } }
      : location === 'provider options precedence' ? { api: url(losing), options: { baseURL: selected } }
        : { api: selected, options: { baseURL: '' } };
    const effective = { settings: { baseURL: url(token) } };
    const report = { providers: { fixture: location === 'model provider api' ? { models: { fixture: effective } } : effective } };
    const scene = openCodeConfigurationScene({ written: { provider: { fixture: authored } }, report: openCodeProjectReport(report),
      env: { ROUTE_VALUE: token, OPENCODE_CONFIG_CONTENT: '{}' } });
    await expectFreshToolResults(scene, [[token, masked], visible('ordinary-channel'), visible(losing), visible(label)]);
  });
}

test('credential provenance comes from its own occurrence even when an unrelated file expands to the same text', async () => {
  const placeholder = '${CHANNEL_LABEL}';
  const raw = '${FIXTURE_RAW_LABEL}';
  const instructions = 'fixture-instructions.md';
  const written = { provider: { fixture: { options: { apiKey: placeholder } } },
    providers: { other: { settings: { authToken: '{env:FIXTURE_AUTH}' } } }, instructions: [`{file:./${instructions}}`] };
  const report = { providers: { fixture: { settings: { apiKey: placeholder } }, other: { settings: { authToken: raw } } },
    instructions: [placeholder] };
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(report),
    files: { [`proj/${instructions}`]: placeholder },
    env: { FIXTURE_AUTH: raw, OPENCODE_CONFIG_CONTENT: '{}' } });
  await expectFreshToolResults(scene, [[raw, masked], visible(placeholder)]);
});
