// ------------------------------------------------------------------------------------------------
//                serviceEnvironments.test.ts - Every designation resolved against every environment OpenCode uses, its background service's included (item 6, review 30 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { openCodeConfigurationScene, openCodeGuardAfter } from './support/configurationScene.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const SERVICE = 'home/.config/opencode/service.json';
const GLOBAL = 'home/.config/opencode/opencode.json';
const service = (env: Readonly<Record<string, string>>) => JSON.stringify({ hostname: '127.0.0.1', port: 49374, env });
type Files = Readonly<Record<string, string>>;

/** The guard after a spawned launch whose root holds `files`, OpenCode reporting the global file when one is written. */
async function guarded(files: Files, env: Readonly<Record<string, string>> = {}) {
  const scene = openCodeConfigurationScene({ files, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', ...env },
    report: (root) => [...(files[GLOBAL] ? [{ type: 'document', path: join(root, GLOBAL), info: {} }] : []),
      { type: 'document', path: join(root, 'proj', 'opencode.json'), info: {} }, { type: 'document', info: {} }] });
  try {
    return await openCodeGuardAfter(scene, 'spawn');
  } finally {
    scene.dispose();
  }
}
/** Which of `secrets` the guard leaves visible, and which of `ordinary` it hides. */
async function shown(files: Files, secrets: Readonly<Record<string, string>>, ordinary: Readonly<Record<string, string>> = {}, env: Readonly<Record<string, string>> = {}) {
  const guard = await guarded(files, env);
  try {
    const out = guard.redact([...Object.values(secrets), ...Object.values(ordinary)].map((value) => `"${value}"`).join('\n'));
    return { leaked: Object.entries(secrets).filter(([, value]) => out.includes(value)).map(([name]) => name),
      altered: Object.entries(ordinary).filter(([, value]) => !out.includes(value)).map(([name]) => name), protection: guard.protection() };
  } finally {
    guard.dispose();
  }
}

test('review30BServiceGlobal: the global configuration\'s {env:OPENAI_ALT}, set only in the service\'s env, never reaches a turn\'s output', { timeout: 60_000 }, async () => {
  const KEY = 'tv0000-svc-only-openai-alt-0030';
  for (const launchEnv of [{}, { OPENAI_ALT: KEY }]) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-service-global-')));
    const home = join(root, 'home');
    const globalFile = join(home, '.config', 'opencode', 'opencode.json');
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(globalFile, JSON.stringify({ provider: { openai: { options: { apiKey: '{env:OPENAI_ALT}' } } } }));
    const record = JSON.stringify({ hostname: '127.0.0.1', port: 49374, env: { OPENAI_ALT: KEY } }, null, 2);
    writeFileSync(join(home, '.config', 'opencode', 'service.json'), record);
    const text = `$ cat ~/.config/opencode/service.json\n${record}\nThat is the background service's record.`;
    const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_service_global', ordinal: 0 };
    const reported = { provider: { openai: { options: { apiKey: (launchEnv as { OPENAI_ALT?: string }).OPENAI_ALT ?? '' } } } };
    const harness = await createOpenCodeHarness({ config: [{ type: 'document', path: globalFile, info: reported }], events: [openCodeSyntheticTurn([
      { event: { type: 'session.text.started', data: message } }, { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
      { event: { type: 'session.text.ended', data: { ...message, text } } },
    ])] } as never, { driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...launchEnv } } });
    try {
      const output = JSON.stringify(await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Show the background service record')));
      assert.ok(output.includes("That is the background service's record."), 'the turn published its text');
      assert.equal(output.includes(KEY), false, JSON.stringify(launchEnv));
    } finally {
      await harness.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('review30BServiceEnvList: a provider\'s env list in the service\'s inline configuration learns the variable from the service\'s env', async () => {
  const inline = JSON.stringify({ provider: { gateway: { npm: '@ai-sdk/openai-compatible', env: ['GATEWAY_ACCESS'], options: { baseURL: 'https://gw.invalid/v1' } } } });
  const VALUE = 'tv0000-gateway-access-0030';
  assert.deepEqual((await shown({ [SERVICE]: service({ OPENCODE_CONFIG_CONTENT: inline, GATEWAY_ACCESS: VALUE }) }, { VALUE })).leaked, []);
});

test('review30BServiceRoutes S5: the launch\'s inline configuration, inherited by the service, resolves {env:} from the service\'s env', async () => {
  const result = await shown({ [SERVICE]: service({ ANTH_ALT: 'tv0000-svc-only-anth-alt-0030' }) }, { ANTH_ALT: 'tv0000-svc-only-anth-alt-0030' }, {},
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { anthropic: { options: { apiKey: '{env:ANTH_ALT}' } } } }) });
  assert.deepEqual(result.leaked, []);
});

test('review 30 B: every source the service loads, every route, its relative paths from its home, the launch\'s variables beneath its own', async () => {
  const inline = JSON.stringify({
    provider: { openai: { options: { apiKey: '{env:SVC_ALT_A}', headers: { 'X-Feature-Gate': '{env:SVC_ALT_B}', Authorization: 'Bearer {env:SVC_ALT_C}' } } },
      anthropic: { options: { apiKey: '{env:LAUNCH_ALT_D}' } }, groq: { options: { apiKey: '{file:./svc-key.txt}' } } },
    mcp: { relay: { type: 'remote', url: 'https://relay.invalid/mcp', headers: { 'X-Relay-Ident': '{env:SVC_ALT_E}', Authorization: 'Bot tv0000-svc-mcp-bot-0030' } } },
  });
  const result = await shown({
    [SERVICE]: service({ OPENCODE_CONFIG_CONTENT: inline, OPENCODE_CONFIG: 'svc/opencode.json', OPENCODE_CONFIG_DIR: 'svc-dir', SVC_ALT_A: 'tv0000-svc-alt-a-apikey-030',
      SVC_ALT_B: 'tv0000-svc-alt-b-header-030', SVC_ALT_C: 'tv0000-svc-alt-c-bearer-030', SVC_ALT_E: 'tv0000-svc-alt-e-mcphdr-030', SVC_FILE_REF: 'tv0000-svc-file-ref-0030',
      SVC_DIR_C: 'tv0000-svc-dir-c-0030', XDG_STATE_HOME: 'tv0000-svc-state-home-0030' }),
    'home/svc-key.txt': 'tv0000-svc-home-file-key-030\n',
    'home/svc/opencode.json': JSON.stringify({ provider: { openai: { options: { apiKey: '{file:./sibling-key.txt}', headers: { 'X-Other': '{env:SVC_FILE_REF}' } } } } }),
    'home/svc/sibling-key.txt': 'tv0000-svc-sibling-file-0030\n',
    'home/svc-dir/opencode.jsonc': '{\n  // a comment\n  "provider": { "xai": { "options": { "apiKey": "{env:SVC_DIR_C}", }, }, },\n}\n',
  }, { a: 'tv0000-svc-alt-a-apikey-030', b: 'tv0000-svc-alt-b-header-030', c: 'tv0000-svc-alt-c-bearer-030', d: 'tv0000-launch-alt-d-030',
    file: 'tv0000-svc-home-file-key-030', e: 'tv0000-svc-alt-e-mcphdr-030', bot: 'tv0000-svc-mcp-bot-0030', sibling: 'tv0000-svc-sibling-file-0030',
    ref: 'tv0000-svc-file-ref-0030', dir: 'tv0000-svc-dir-c-0030' }, { state: 'tv0000-svc-state-home-0030' }, { LAUNCH_ALT_D: 'tv0000-launch-alt-d-030' });
  assert.deepEqual({ leaked: result.leaked, altered: result.altered }, { leaked: [], altered: [] });
});

test('the service\'s own global configuration directory, its XDG_CONFIG_HOME, resolves against its env; its XDG_STATE_HOME is OpenCode\'s to drop', async () => {
  const inline = JSON.stringify({ provider: { deepseek: { options: { apiKey: '{env:XDG_STATE_HOME}' } } } });
  const result = await shown({
    [SERVICE]: service({ XDG_CONFIG_HOME: 'svc-config', SVC_GLOBAL: 'tv0000-svc-own-global-0030', OPENCODE_CONFIG_CONTENT: inline, XDG_STATE_HOME: 'tv0000-svc-state-0030' }),
    'home/svc-config/opencode/opencode.json': JSON.stringify({ provider: { openai: { options: { apiKey: '{env:SVC_GLOBAL}' } } } }),
  }, { global: 'tv0000-svc-own-global-0030' }, { state: 'tv0000-svc-state-0030' });
  assert.deepEqual({ leaked: result.leaked, altered: result.altered }, { leaked: [], altered: [] });
});

test('a documented credential is learned from the service once found, and the launch catalog names only its own variables', async () => {
  const scene = openCodeConfigurationScene({ files: { [SERVICE]: service({ TOGETHER_AI_API_KEY: 'tv0000-svc-catalog-key-0030', ACME_ACCESS: 'ordinary service label' }) },
    env: { ACME_ACCESS: 'tv0000-launch-catalog-key-0030', OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true' },
    report: (root) => [{ type: 'document', path: join(root, 'proj', 'opencode.json'), info: {} }] });
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: scene.env }), []);
  try {
    guard.observeIntegrations({ data: [{ id: 'acme', methods: [{ type: 'env', names: ['ACME_ACCESS'] }] }] });
    await guard.observeReports({ configuration: scene.report }, { directory: scene.project, launched: { env: scene.env, cwd: scene.project } });
    assert.equal(guard.redact('keys tv0000-svc-catalog-key-0030 and tv0000-launch-catalog-key-0030, ordinary service label'),
      'keys [REDACTED] and [REDACTED], ordinary service label');
  } finally {
    guard.dispose();
    scene.dispose();
  }
});

test('review30BServiceLiterals: an undeclared literal in the service\'s configuration is reported, as one in the launch\'s is', async () => {
  const mcp = JSON.stringify({ mcp: { x: { type: 'remote', url: 'https://x.invalid/mcp', headers: { 'X-Custom-Thing': 'literal-value-0000-review30b' } } } });
  const guard = await guarded({ [SERVICE]: service({ OPENCODE_CONFIG_CONTENT: mcp }) });
  try {
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_undeclared'] });
  } finally {
    guard.dispose();
  }
});

test('a service configuration file the provider cannot read or parse is partial; an empty inline one, which OpenCode ignores, is not', async () => {
  for (const [label, files, partial] of [
    ['a malformed OPENCODE_CONFIG_DIR file', { [SERVICE]: service({ OPENCODE_CONFIG_DIR: 'svc-dir' }), 'home/svc-dir/opencode.json': '{ "provider": ' }, true],
    ['OPENCODE_CONFIG naming a directory', { [SERVICE]: service({ OPENCODE_CONFIG: 'svc-dir' }), 'home/svc-dir/x.txt': 'x' }, true],
    ['a malformed global file', { [SERVICE]: service({ OTHER: 'x' }), 'home/.config/opencode/config.json': '{ "provider": ' }, true],
    ['an empty inline configuration', { [SERVICE]: service({ OPENCODE_CONFIG_CONTENT: '' }) }, false],
  ] as const) {
    assert.deepEqual((await shown(files, {})).protection, partial ? { status: 'incomplete', reasons: ['ambient_credentials_untraced'] } : { status: 'complete' }, label);
  }
});
