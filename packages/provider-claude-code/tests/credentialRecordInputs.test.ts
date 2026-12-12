// ------------------------------------------------------------------------------------------------
//                credentialRecordInputs.test.ts - Every input one process's record holds, wherever it came from
// ------------------------------------------------------------------------------------------------
// One process's record, driven by hand (tests/support/recordedRead.ts): a manifest replaced after Claude loaded it keeps both
// versions, each judged with its own declarations; a read before Claude starts that completes late is classified before the
// release; one plugin candidate's undecided match leaves another's definite one standing; and a plugin root only Claude's init
// names leaves its definition to come, however often its reads were missed.

import assert from 'node:assert/strict';
import { rename, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';

import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { plugin } from './support/arrivalOrders.js';
import { temporaryDirectory } from './support/harness.js';
import { until } from './support/realPeer.js';
import { recordedRead } from './support/recordedRead.js';

const OPTION = 'test-value-0140-option';
const MANIFEST = 'plugins/vault/.claude-plugin/plugin.json';
/** Claude's report of `vault`'s server, its option resolved to `label`. */
const vault = (label: string) => [{ name: 'plugin:vault:svc', status: 'connected', transport: 'stdio', scope: 'dynamic', source: 'plugin',
  config: { type: 'stdio', command: '/bin/vault-mcp', args: [`--label=${label}`] } }];

async function home(t: TestContext, files: Record<string, unknown>): Promise<string> {
  const root = await temporaryDirectory(t);
  await writeFiles(root, { 'work/README.md': 'The session\'s folder.\n', ...files });
  return root;
}

const context = (root: string, plugins: readonly (readonly [string, string])[] = [['vault', join(root, 'plugins', 'vault')]]) => ({
  env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude') }, cwd: join(root, 'work'), plugins });

/** `path` replaced at once, as an update writes a new file beside it and renames it into place. */
async function replace(path: string, value: unknown): Promise<void> {
  await writeFile(`${path}.next`, JSON.stringify(value));
  await rename(`${path}.next`, path);
}

test('a manifest replaced after the read before Claude starts, dropping its sensitive declaration: the resolved argument stays masked through every later input', {
  timeout: 60_000 }, async (t) => {
  const root = await home(t, { [MANIFEST]: plugin('vault', true) });
  const read = recordedRead(t, context(root));
  await read.beforeStart().release();
  await replace(join(root, MANIFEST), plugin('vault', false));
  read.start();
  read.stderr(`startup: ${OPTION} westward end\n`);
  // The report's own pass reads the replacement before the status reply comes.
  await read.files();
  await read.status(vault(OPTION));
  assert.equal((await read.release()).shown, `startup: ${PLACEHOLDER} westward end\n`);
  assert.equal(await read.afterAll(`again: ${OPTION} westward end\n`), `again: ${PLACEHOLDER} westward end\n`);
});

test('a manifest replaced after the read before Claude starts, adding a sensitive declaration: the version read later is judged too, and masks the argument', {
  timeout: 60_000 }, async (t) => {
  const root = await home(t, { [MANIFEST]: plugin('vault', false) });
  const read = recordedRead(t, context(root));
  await read.beforeStart().release();
  await replace(join(root, MANIFEST), plugin('vault', true));
  read.start();
  read.stderr(`startup: ${OPTION} westward end\n`);
  await read.files();
  await read.status(vault(OPTION));
  assert.equal((await read.release()).shown, `startup: ${PLACEHOLDER} westward end\n`);
});

test('the accepted cost: a manifest reloaded without its sensitive declaration, its option now ordinary text, keeps that text masked', {
  timeout: 60_000 }, async (t) => {
  const root = await home(t, { [MANIFEST]: plugin('vault', true) });
  const read = recordedRead(t, context(root));
  await read.beforeStart().release();
  await replace(join(root, MANIFEST), plugin('vault', false));
  read.start();
  read.stderr('startup: eastward westward end\n');
  await read.files();
  await read.status(vault('eastward'));
  // Either version may be the one Claude used: the one that declared the option sensitive still protects it.
  assert.equal((await read.release()).shown, `startup: ${PLACEHOLDER} westward end\n`);
});

test('a read before Claude starts completing after the status reply, the report\'s own file pass still held: what it read is classified before the release', {
  timeout: 60_000 }, async (t) => {
  const root = await home(t, { [MANIFEST]: plugin('vault', true) });
  const read = recordedRead(t, context(root));
  const prior = read.beforeStart();
  read.start();
  read.stderr(`startup: ${OPTION} westward end\n`);
  await read.status(vault(OPTION));
  await prior.release();
  assert.equal((await read.release()).shown, `startup: ${PLACEHOLDER} westward end\n`);
});

// A native read whose plugin tree is slow: its read before Claude starts outlives its budget, the global configuration read and its
// plugin's files not, as the read's own report starts. Its file pass is held too, and neither reply has come.
const FILE_ONLY = 'test-value-0144-file-only';
for (const subscribed of [false, true]) {
  test(`a slow plugin tree, the global configuration's env literal read ${subscribed ? 'once' : 'before'} the report read starts: a release before either reply or any completed pass masks it, an ordinary control beside it`, {
    timeout: 60_000 }, async (t) => {
    const root = await home(t, { '.claude/.claude.json': { env: { FILE_ONLY_TOKEN: FILE_ONLY } }, [MANIFEST]: plugin('vault', true) });
    const read = recordedRead(t, context(root));
    const prior = read.beforeStart(undefined, (path) => path.startsWith(join(root, 'plugins') + sep));
    if (subscribed) read.start();
    read.stderr(`startup: ${FILE_ONLY} westward end\n`);
    // The read reaches the plugin tree only once the global configuration is read: what it found is in the record.
    prior.proceed();
    await until(() => prior.stalled());
    read.start();
    // Before any release, the guard has learned it: the reader ran as the record kept the file, or as the read started.
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(read.learned.some((text) => text.includes(FILE_ONLY)), 'learned before any release');
    assert.equal((await read.release()).shown, `startup: ${PLACEHOLDER} westward end\n`);
  });
}

// The managed login's key in the global config Claude's own configuration selects: a dedicated CLAUDE_CONFIG_DIR's `.claude.json`,
// beside a home whose own `.claude.json` holds another (both synthetic).
const API_KEY = 'test-value-0151-primary-api-key';
const HOME_KEY = 'test-value-0152-home-only-key';
test('a dedicated CLAUDE_CONFIG_DIR\'s literal primaryApiKey, a slow plugin tree, the reader subscribed and both replies outstanding: a release at the deadline masks it, and the home\'s own .claude.json is not read', {
  timeout: 60_000 }, async (t) => {
  const root = await home(t, { 'config/.claude.json': { primaryApiKey: API_KEY }, '.claude.json': { primaryApiKey: HOME_KEY }, [MANIFEST]: plugin('vault', true) });
  const read = recordedRead(t, { env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, 'config') }, cwd: join(root, 'work'),
    plugins: [['vault', join(root, 'plugins', 'vault')]] });
  const prior = read.beforeStart(undefined, (path) => path.startsWith(join(root, 'plugins') + sep));
  read.start();
  read.stderr(`startup: ${API_KEY} ${HOME_KEY} westward end\n`);
  prior.proceed();
  await until(() => prior.stalled());
  assert.equal((await read.release()).shown, `startup: ${PLACEHOLDER} ${HOME_KEY} westward end\n`);
  assert.equal(read.completed(join(root, '.claude.json')), false, 'the home\'s own .claude.json was never read');
});

/** Two marketplaces' entries for `vault`: alpha's fixed command and sensitive `LABEL`, beta's command naming a settings value. */
const ENTRIES = {
  alpha: { command: '/bin/vault-mcp', sensitive: true },
  beta: { command: '${TOOLS_DIR}/vault-mcp', sensitive: false },
} as const;
const LABEL = 'test-value-0142-label';

for (const order of [['alpha', 'beta'], ['beta', 'alpha']] as const) {
  test(`two marketplaces' entries for one plugin, settings withheld (${order.join(', ')}): the entry the report matches masks its sensitive argument, the one still undecided takes nothing away, and the ordinary sibling stays`, {
    timeout: 60_000 }, async (t) => {
    const option = (sensitive: boolean) => ({ type: 'string', title: 'Option', description: 'An option', ...(sensitive ? { sensitive: true } : {}) });
    const marketplace = ({ command, sensitive }: (typeof ENTRIES)[keyof typeof ENTRIES]) => ({ plugins: [{ name: 'vault', strict: false,
      userConfig: { LABEL: option(sensitive), ZONE: option(false) },
      mcpServers: { svc: { command, args: ['--label=${user_config.LABEL}', '--zone=${user_config.ZONE}'] } } }] });
    const root = await home(t, { 'plugins/vault/README.md': 'A plugin whose manifest is its marketplace entry.\n',
      'alpha/.claude-plugin/marketplace.json': marketplace(ENTRIES.alpha), 'beta/.claude-plugin/marketplace.json': marketplace(ENTRIES.beta) });
    await writeFiles(root, { '.claude/plugins/installed_plugins.json': { version: 2, plugins: { 'vault@alpha': [{ scope: 'user', installPath: join(root, 'plugins', 'vault') }] } },
      '.claude/plugins/known_marketplaces.json': Object.fromEntries(order.map((name) => [name, { installLocation: join(root, name) }])) });
    const read = recordedRead(t, context(root, []));
    read.start();
    read.stderr(`startup: --label=${LABEL} --zone=westward end\n`);
    await read.files();
    await read.status([{ name: 'plugin:vault:svc', status: 'connected', transport: 'stdio', scope: 'dynamic', source: 'plugin',
      config: { type: 'stdio', command: '/bin/vault-mcp', args: [`--label=${LABEL}`, '--zone=westward'] } }]);
    assert.equal((await read.release()).shown, `startup: --label=${PLACEHOLDER} --zone=westward end\n`);
  });
}

test('a plugin root only Claude\'s init names, its files the only input the record lacks: the reply\'s ordinary X-Team stays visible', {
  timeout: 60_000 }, async (t) => {
  const secret = 'test-value-0143-fresh';
  const root = await home(t, { '.claude/settings.json': {}, 'plugins/fresh/.claude-plugin/plugin.json': { name: 'fresh',
    userConfig: { TOKEN: { type: 'string', title: 'Token', description: 'A token', sensitive: true } },
    mcpServers: { svc: { type: 'http', url: 'https://fresh.example.invalid/mcp', headers: { Authorization: 'Bearer ${user_config.TOKEN}', 'X-Team': 'platform' } } } } });
  const read = recordedRead(t, context(root, [['fresh', join(root, 'plugins', 'fresh')]]));
  // The read before Claude started knew no such plugin: everything else it read is in the record.
  await read.beforeStart([]).release();
  read.start();
  read.stderr(`startup: X-Team: platform Bearer ${secret} end\n`);
  await read.settings({ effective: {} });
  await read.status([{ name: 'plugin:fresh:svc', status: 'connected', transport: 'http', scope: 'dynamic', source: 'plugin',
    config: { type: 'http', url: 'https://fresh.example.invalid/mcp', headers: { Authorization: `Bearer ${secret}`, 'X-Team': 'platform' } } }]);
  const released = await read.release();
  assert.equal(released.shown, `startup: X-Team: platform ${PLACEHOLDER} end\n`);
  assert.equal(released.pending, true, 'what the plugin\'s definition decides waits for it');
});
