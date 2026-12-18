// ------------------------------------------------------------------------------------------------
//                credentialArrivalReader.test.ts - One reader, run as each of Claude Code's replies arrives
// ------------------------------------------------------------------------------------------------
// The provider's reader runs on each arrival (the status reply, the settings reply, its file reads) over what has arrived so far,
// with the classification and encoders of the full read. What every input it depends on has supplied is learned at once: an
// effective hook's literal header, the msal spelling of an Azure secret the settings set, an identity provider's Basic once its
// issuer's stored secret is read. What an unread input decides waits for it: a managed header's reference to a launch value the
// global configuration may override is never expanded with the launch environment alone.

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { claudeCodeRotatingHeaders } from '../src/node/ambient.js';
import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { createClaudeCodeCredentialGuard } from '../src/node/credentials.js';
import { claudeCodeLearnedText, type ClaudeCodeLearnedValue } from '../src/node/credentialVariables.js';
import { createClaudeCodeProcessReporter } from '../src/node/diagnostics.js';
import { createClaudeCodeLearning } from '../src/node/learning.js';
import { ClaudeCodeSecureStores, createClaudeCodeProcessInputs } from '../src/node/processInputs.js';
import { claudeCodeReportRead } from '../src/node/reportLearning.js';
import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { withSlowSettings } from './support/learning.js';
import { INITIALIZE, openRealPeer, until } from './support/realPeer.js';
import { reply, scripted, WITHHELD } from './support/reportPeer.js';
import { sdkSpellings } from './support/tokenRequestStores.js';

const STATUS = reply('recorded-status-0', { mcpServers: [] });
const HOOK = 'test-value-0110-hook-token';
const AZURE = 'test-value-0111+/ =&é-azure';
const IDP = { issuer: 'https://idp.example.invalid', key: 'https://idp.example.invalid/', secret: 'test-value-0112+/ =%&-idp' };
/** A settings value, and the spelling the user's settings file writes it in (an escape), which only that file shows. */
const ESCAPED = { value: 'test-value-0116-escaped', written: 'test-value-0116\\u002descaped' };
const SETTINGS_FILE = `{ "env": { "API_TOKEN": "${ESCAPED.written}" } }`;
const QUOTED = `settings: "API_TOKEN": "${ESCAPED.written}" end\n`;

/** A session whose settings reply, which arrives first, carries `effective`, its status withheld past the deadline; Claude writes `line` as it starts. */
async function settingsFirst(t: TestContext, effective: Record<string, unknown>, line: string, files: Record<string, unknown> = {}, env: Record<string, string> = {},
  openUntil?: (text: string) => boolean) {
  const settings = reply('recorded-settings-0', { effective, sources: [] });
  return scripted(t, { responses: { initialize: [INITIALIZE], get_settings: [settings], mcp_status: [STATUS] }, steps: WITHHELD('mcp_status') },
    line, () => files, { env }, openUntil);
}

/**
 * What only Claude's settings reply carries: an HTTP hook's literal token (beside a header naming a variable no settings set, which
 * waits), an Azure secret, a cross-app identity provider.
 */
const EFFECTIVE = (clientId: string) => ({
  hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'http', url: 'https://hooks.example.invalid/check', allowedEnvVars: ['REGION'],
    headers: { Authorization: `Bearer ${HOOK}`, 'X-Region': '$REGION' } }] }] },
  env: { AZURE_CLIENT_SECRET: AZURE },
  xaaIdp: { issuer: IDP.issuer, clientId, callbackPort: 8080 },
});

for (const clientId of ['arrival idp+1', '']) {
  test(`settings arriving first: an effective hook's literal token, an Azure secret's msal spelling and the identity provider's Basic (client ID ${
    JSON.stringify(clientId)}) are masked on the startup line`, { timeout: 60_000 }, async (t) => {
    const basic = (await sdkSpellings(clientId, IDP.secret)).basic!;
    const effective = EFFECTIVE(clientId);
    const line = `startup: ${HOOK} ${encodeURIComponent(AZURE)} ${basic} end\n`;
    // The issuer's secret is in Claude's secure storage, which the provider reads before Claude starts; nothing it reads names the
    // hook, the Azure secret or the identity provider, which only Claude's settings reply carries.
    const run = await settingsFirst(t, effective, `process.stderr.write(${JSON.stringify(line)});`,
      { '.claude/.credentials.json': { mcpXaaIdpConfig: { [IDP.key]: { clientSecret: IDP.secret } } } });
    await run.opened;
    assert.equal(run.text(), `startup: ${PLACEHOLDER} ${PLACEHOLDER} ${PLACEHOLDER} end\n`);
  });
}

test('a managed header naming a launch value the global configuration overrides: the launch value stays visible, the header credential is masked once that layer is read', {
  timeout: 60_000 }, async (t) => {
  const credential = 'test-value-0113-region-credential';
  const effective = { managedMcpServers: { region: { type: 'http', url: 'https://region.example.invalid/mcp', headers: { Authorization: 'Bearer ${PROJECT_REGION}' } } } };
  const start = 'startup: region northwest end\n';
  const later = `later: ${credential} in northwest end\n`;
  const run = await settingsFirst(t, effective, `process.stderr.write(${JSON.stringify(start)}); setTimeout(() => process.stderr.write(${JSON.stringify(later)}), 3_000);`,
    { '.claude/.claude.json': { env: { PROJECT_REGION: credential } } }, { PROJECT_REGION: 'northwest' }, (text) => text.includes('later:'));
  await run.opened;
  assert.equal(run.text(), `${start}later: ${PLACEHOLDER} in northwest end\n`);
  // The files were read with the settings reply before the wait ended: nothing waited as the hold was released.
  assert.ok(!run.diagnostics.some((entry) => entry.reasonCode === 'claude_code_mcp_values_pending'), JSON.stringify(run.diagnostics));
});

test('the settings reply is read the moment it arrives, before any file read can have ended', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const managed = 'test-value-0115-managed-header';
  const basic = (await sdkSpellings('arrival idp+1', IDP.secret)).basic!;
  let answer: (settings: unknown) => void = () => undefined;
  const query = { getSettings: () => new Promise((resolve) => { answer = resolve; }), mcpServerStatus: () => new Promise<never>(() => undefined) };
  const learned: string[] = [];
  const waiting: boolean[] = [];
  const learn = (values: readonly ClaudeCodeLearnedValue[]) => { learned.push(...values.map(claudeCodeLearnedText)); };
  const inputs = createClaudeCodeProcessInputs({ env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') }, cwd: home,
    stores: new ClaudeCodeSecureStores().set(join(home, '.claude', '.credentials.json'), { mcpXaaIdpConfig: { [IDP.key]: { clientSecret: IDP.secret } } }) }, learn);
  const read = claudeCodeReportRead(() => query, inputs, { status: () => undefined, waiting: (state) => { waiting.push(state.pending); }, read: () => undefined });
  void read(() => undefined, () => undefined, learn);
  answer({ effective: { ...EFFECTIVE('arrival idp+1'), managedMcpServers: { corp: { type: 'http', url: 'https://corp.example.invalid/mcp',
    headers: { Authorization: `Bearer ${managed}`, 'X-Region': '${PROJECT_REGION}' } } } }, sources: [] });
  // One turn of the event loop: a file read (open, stat, read, close) takes several, so only the reply itself has been read.
  await new Promise((resolve) => setImmediate(resolve));
  for (const value of [HOOK, encodeURIComponent(AZURE), basic, managed]) assert.ok(learned.some((text) => text.includes(value)), value);
  // The headers naming variables no settings set wait for the files, which the global configuration's `env` may set them in.
  assert.equal(waiting.at(-1), true);
});

test('an escaped settings value, its file read before the deadline: a startup line quoting the file is masked, and nothing waits', { timeout: 60_000 }, async (t) => {
  const run = await settingsFirst(t, { env: { API_TOKEN: ESCAPED.value } }, `process.stderr.write(${JSON.stringify(QUOTED)});`,
    { '.claude/settings.json': SETTINGS_FILE });
  await run.opened;
  assert.ok(!run.text().includes(ESCAPED.written), run.text());
  assert.ok(!run.diagnostics.some((entry) => entry.reasonCode === 'claude_code_mcp_values_pending'), JSON.stringify(run.diagnostics));
});

// The wait for the report ending (`settle`) before the reader has read the files with the settings reply, or after: no session
// can hold a file read back, so the process's reporter and its guard are driven directly, by the reader the session uses. Each
// value the settings reply alone gives (an env value, an HTTP hook's header, a managed server's header) may be written in its
// settings file in a spelling only that file shows.
const SETTINGS_VALUES = [
  ['an env value', { env: { API_TOKEN: ESCAPED.value } }],
  ['an HTTP hook header', { hooks: { Stop: [{ hooks: [{ type: 'http', url: 'https://hooks.example.invalid/stop', headers: { Authorization: 'Bearer test-value-0117-hook' } }] }] } }],
  ['a managed server header', { managedMcpServers: { corp: { type: 'http', url: 'https://corp.example.invalid/mcp', headers: { Authorization: 'Bearer test-value-0118-managed' } } } }],
] as const;
/** A held line quoting the settings file, then `effective` as the settings reply, then the hold released before or after the reader read the files. */
async function released(t: TestContext, effective: Readonly<Record<string, unknown>>, readFirst: boolean) {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/settings.json': SETTINGS_FILE, 'work/README.md': 'The session\'s folder.\n' });
  const guard = createClaudeCodeCredentialGuard([], { always: true })!;
  const pending: string[] = [];
  let shown = '';
  const inputs = createClaudeCodeProcessInputs({ env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') }, cwd: join(home, 'work') },
    (values) => guard.learn(values));
  const reporter = createClaudeCodeProcessReporter({ guard, harnessLogs: [], hold: true, inputs, onValuesPending: () => pending.push('pending'),
    stderr: (chunk) => { shown += Buffer.from(chunk).toString('utf8'); } });
  let answer: (settings: unknown) => void = () => undefined;
  const query = { getSettings: () => new Promise((resolve) => { answer = resolve; }), mcpServerStatus: () => new Promise<never>(() => undefined) };
  const waiting: boolean[] = [];
  const read = claudeCodeReportRead(() => query, inputs,
    { status: reporter.statusSettled, waiting: (state) => { waiting.push(state.pending); reporter.waiting(state); }, read: reporter.reportRead });
  void read(() => undefined, () => undefined, (values) => guard.learn(values));
  reporter.onStderr(QUOTED);
  answer({ effective });
  if (readFirst) await until(() => waiting.at(-1) === false);
  else await new Promise((resolve) => setImmediate(resolve));
  await reporter.settle();
  return { pending, shown };
}

for (const [label, effective] of SETTINGS_VALUES) {
  for (const readFirst of [false, true]) {
    test(`${label} from the settings reply, the hold released ${readFirst ? 'after' : 'before'} the settings file is read: ${readFirst
      ? 'nothing waits' : 'its file spelling waits, and the release reports a value pending'}`, { timeout: 60_000 }, async (t) => {
      const run = await released(t, effective, readFirst);
      assert.deepEqual(run.pending, readFirst ? [] : ['pending']);
      // The env value's escaped spelling: shown as Claude quoted it before the read, masked after.
      if ('env' in effective) assert.equal(run.shown.includes(ESCAPED.written), !readFirst, run.shown);
    });
  }
}

test('a hook header naming a variable no settings set, the hold released before the files are read: it waits, and the release reports a value pending', {
  timeout: 60_000 }, async (t) => {
  const run = await released(t, { hooks: { Stop: [{ hooks: [{ type: 'http', url: 'https://hooks.example.invalid/stop', allowedEnvVars: ['REGION'],
    headers: { 'X-Region': '$REGION' } }] }] } }, false);
  assert.deepEqual(run.pending, ['pending']);
});

test('a session in the home directory: an escaped settings value a reply without sources names is masked in its file spelling once the file is read', {
  timeout: 60_000 }, async (t) => {
  const received: Buffer[] = [];
  const settings = reply('recorded-settings-0', { effective: { env: { API_TOKEN: ESCAPED.value } } });
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE], get_settings: [settings], mcp_status: [STATUS] }, steps: [] },
    { limits: { credentialReadMs: 1_500 }, stderr: (chunk) => { received.push(Buffer.from(chunk)); } });
  // Claude's settings file appears after the provider's read before Claude starts, so only the read with Claude's report sees it.
  // From the home directory, the project's settings file is the user's: one file, whose spelling the reported value takes.
  const write = `fs.mkdirSync(process.env.HOME + '/.claude', { recursive: true }); fs.writeFileSync(process.env.HOME + '/.claude/settings.json', ${
    JSON.stringify(SETTINGS_FILE)}); process.stderr.write(${JSON.stringify(QUOTED)});`;
  const executable = join(peer.directory, 'claude');
  await writeFile(executable, (await readFile(executable, 'utf8')).replace('function session() {', `function session() { ${write}`));
  const session = await peer.session(undefined, peer.directory);
  await until(() => Buffer.concat(received).toString('utf8').includes(' end'));
  await session.close({ reason: 'shutdown' });
  const text = Buffer.concat(received).toString('utf8');
  assert.ok(text.includes(PLACEHOLDER) && !text.includes(ESCAPED.written), text);
});

test('the reader, the session\'s folder settings a link to the user\'s: one file, so the reported value takes its spelling', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/settings.json': SETTINGS_FILE });
  await mkdir(join(home, 'work'));
  // The project's settings path and the user's differ as text and name one file.
  await symlink(join(home, '.claude'), join(home, 'work', '.claude'));
  const learned = (await claudeCodeReportedCredentials({ settingsEnv: { API_TOKEN: ESCAPED.value }, effective: { env: { API_TOKEN: ESCAPED.value } } },
    { env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') }, cwd: join(home, 'work') })).map(claudeCodeLearnedText);
  assert.ok(learned.some((text) => text.includes(ESCAPED.written)), JSON.stringify(learned));
});

test('a late settings reply can confirm rotating headers after a newer read settled, with MCP still pending', { timeout: 15_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const sites = new Set<string>();
  const inputs = createClaudeCodeProcessInputs({ env: { HOME: home }, cwd: home, onUntraced: (site) => sites.add(site) }, () => undefined);
  const hooks = { status() {}, waiting() {}, read() {} };
  const empty = () => undefined;
  const settings = Promise.withResolvers<unknown>();
  const status = Promise.withResolvers<unknown>();
  const first = claudeCodeReportRead(() => ({ getSettings: () => settings.promise, mcpServerStatus: () => status.promise }), inputs, hooks);
  const second = claudeCodeReportRead(() => ({ getSettings: async () => ({ effective: {} }), mcpServerStatus: async () => [] }), inputs, hooks);
  const reading = first(empty, empty, empty);
  try {
    await second(empty, empty, empty);
    assert.ok(!sites.has('helper:customHeadersHelper'));
    const policy = { customHeadersHelper: '/fixture/late-policy' };
    settings.resolve({ effective: policy, sources: [{ source: 'policySettings', settings: policy }] });
    await until(() => sites.has('helper:customHeadersHelper'));
  } finally {
    settings.resolve({});
    status.resolve([]);
    await reading;
  }
});

/** Reuse one process across settings changes. No helper runs and each report sees the same private test directory. */
async function headerReloads(t: TestContext) {
  const home = await temporaryDirectory(t);
  const policy = join(home, 'policy');
  const sites = new Set<string>();
  const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_MANAGED_SETTINGS_PATH: policy };
  const inputs = createClaudeCodeProcessInputs({ env, cwd: join(home, 'work'), onUntraced: (site) => sites.add(site) }, () => undefined);
  const learning = createClaudeCodeLearning(createClaudeCodeCredentialGuard([], { always: true }), 1_000);
  const hooks = { status() {}, waiting() {}, read() {} };
  const observed = () => sites.has('helper:customHeadersHelper');
  const load = async (sources: readonly unknown[]) => {
    const read = claudeCodeReportRead(() => ({ getSettings: async () => ({ effective: {}, sources }), mcpServerStatus: async () => [] }), inputs, hooks);
    assert.equal(await learning.budget().wait(read), 'learned');
    return observed();
  };
  return { home, inputs, learning, hooks, observed, load, removePolicy: () => rm(join(policy, 'managed-settings.json')) };
}

for (const scenario of ['later command', 'later clear', 'previous command', 'deleted command'] as const) {
  test(`machine headers at the drop-in deadline with a ${scenario}`, { timeout: 15_000 }, async (t) => {
    const { home, inputs, learning, load, hooks, observed } = await headerReloads(t);
    const helper = { customHeadersHelper: '/fixture/machine-headers' };
    const dropIn = 'policy/managed-settings.d/20-headers.json';
    await writeFiles(home, {
      'policy/managed-settings.json': { forceLoginGatewayUrl: 'https://gateway.fixture.invalid' },
      [dropIn]: helper,
    });
    if (scenario === 'previous command' || scenario === 'deleted command') {
      assert.equal(await load([]), false);
      // An explicit source list can finish before the provisional scan learns the prior command.
      await until(() => inputs.settingsRead().files(true).some(({ origin, document }) =>
        origin === 'machine' && document?.customHeadersHelper === helper.customHeadersHelper));
      if (scenario === 'deleted command') await rm(join(home, dropIn));
    }
    if (scenario === 'later clear') await writeFiles(home, { 'policy/managed-settings.d/30-clear.json': { customHeadersHelper: '' } });
    const held = scenario === 'previous command' ? dropIn : 'policy/managed-settings.d/10-slow.json';
    await withSlowSettings(join(home, held), async (answer) => {
      const finished = Promise.withResolvers<void>();
      const settings = { env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Fixture: static-value' } };
      const read = claudeCodeReportRead(() => ({
        getSettings: async () => ({ effective: settings, sources: [{ source: 'policySettings', policyOrigin: 'remote', settings }] }),
        mcpServerStatus: async () => [],
      }), inputs, { ...hooks, read: () => finished.resolve() });
      const expected = scenario === 'later command' || scenario === 'previous command';
      try {
        assert.equal(await learning.budget().wait(read), 'unfinished');
        assert.equal(observed(), expected, 'use available files in precedence order at the deadline');
      } finally {
        // An earlier file settling last cannot beat a later override.
        await answer(scenario === 'deleted command' ? {} : { customHeadersHelper: '' });
        await finished.promise;
      }
      assert.equal(observed(), expected, 'late answers cannot retract or spuriously add a warning');
    });
  });
}

test('a late file pass cannot warn about a helper the final pass saw deleted', { timeout: 15_000 }, async (t) => {
  const { home, inputs, hooks, observed } = await headerReloads(t);
  const settings = Promise.withResolvers<unknown>();
  const status = Promise.withResolvers<unknown>();
  const read = claudeCodeReportRead(() => ({
    getSettings: () => settings.promise, mcpServerStatus: () => status.promise,
  }), inputs, hooks);
  const userFile = () => inputs.settingsRead().files(true).find(({ source }) => source === 'userSettings');
  const ignore = () => undefined;
  // Hold each pass after it has read settings but before it can publish a file-only warning.
  await withSlowSettings(join(home, '.claude/.claude.json'), async (answer) => {
    const reading = read(ignore, ignore, ignore);
    try {
      await until(() => userFile() !== undefined);
      await writeFiles(home, { '.claude/settings.json': { customHeadersHelper: '/fixture/old-headers' } });
      settings.resolve({ effective: {} });
      await until(() => userFile()?.document?.customHeadersHelper === '/fixture/old-headers');
      await rm(join(home, '.claude/settings.json'));
      status.resolve([]);
      await until(() => userFile()?.document === undefined);
      assert.equal(observed(), false);
    } finally {
      settings.resolve({});
      status.resolve([]);
      await answer({});
      await reading;
    }
    assert.equal(observed(), false);
  });
});

for (const state of ['available', 'held', 'deleted'] as const) {
  test(`a previously suppressed helper at the settings deadline with the user file ${state}`,
    { timeout: 15_000 }, async (t) => {
      const { home, load, removePolicy, ...reader } = await headerReloads(t);
      assert.equal(await load([]), false);
      const user = { customHeadersHelper: '/fixture/user-headers' };
      const managed = { env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Fixture: static-value' } };
      await writeFiles(home, { '.claude/settings.json': user, 'policy/managed-settings.json': managed });
      assert.equal(await load([{ source: 'userSettings', settings: user }, { source: 'policySettings', settings: managed }]), false);
      await removePolicy();
      const path = join(home, '.claude/settings.json');
      // A pending read can reuse the last helper. An observed deletion must replace it.
      if (state === 'deleted') await rm(path);
      if (state === 'held') {
        await withSlowSettings(path, async (answer) => {
          await checkDeadline(reader, true, () => answer(user));
        });
      } else await checkDeadline(reader, state === 'available');
    });
}

async function checkDeadline({ inputs, learning, hooks, observed }: Pick<Awaited<ReturnType<typeof headerReloads>>, 'inputs' | 'learning' | 'hooks' | 'observed'>,
  expectWarning: boolean, release?: () => Promise<void>) {
  const settings = Promise.withResolvers<unknown>();
  const finished = Promise.withResolvers<void>();
  const read = claudeCodeReportRead(() => ({ getSettings: () => settings.promise, mcpServerStatus: async () => [] }), inputs,
    { ...hooks, read: () => finished.resolve() });
  try {
    assert.equal(await learning.budget().wait(read), 'unfinished');
    assert.equal(observed(), expectWarning, 'user helper warning before the late settings reply');
  } finally {
    settings.resolve(undefined);
    await release?.();
    await finished.promise;
  }
}

for (const policyOrigin of [undefined, 'remote', 'immediate']) {
  test(`a deleted gateway command cannot join a later ${policyOrigin ?? 'unspecified'} policy report`, { timeout: 15_000 }, async (t) => {
    const { home, load, removePolicy } = await headerReloads(t);
    const gateway = { customHeadersHelper: '/fixture/machine-headers', forceLoginGatewayUrl: 'https://gateway.fixture.invalid' };
    await writeFiles(home, { 'policy/managed-settings.json': gateway });
    assert.equal(await load([]), false);
    await removePolicy();
    if (policyOrigin !== 'immediate') assert.equal(await load([]), false);
    const settings = { env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Fixture: static-value' } };
    assert.equal(await load([{ source: 'policySettings', policyOrigin: policyOrigin === 'immediate' ? 'remote' : policyOrigin, settings }]), false);
  });
}

test('a complete pass cannot attribute an effective command to an unloaded project file', async (t) => {
  const home = await temporaryDirectory(t);
  const project = join(home, 'work');
  const effective = { customHeadersHelper: '/fixture/hidden-headers' };
  await writeFiles(project, { '.claude/settings.json': effective });
  const sites = new Set<string>();
  await claudeCodeReportedCredentials({ effective, settingsSources: [{ source: 'userSettings', settings: {} }] }, {
    cwd: project, env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') }, onUntraced: (site) => sites.add(site),
  });
  assert.ok(sites.has('helper:customHeadersHelper'));
});

for (const change of ['user command', 'gateway removal'] as const) {
  for (const timing of ['before', 'during'] as const) {
    test(`a prior ${change} observed ${timing} the prompt read counts at its deadline`, { timeout: 15_000 }, async (t) => {
      const { home, inputs, learning, hooks, observed } = await headerReloads(t);
      const user = change === 'user command';
      const helper = { customHeadersHelper: '/fixture/held-command' };
      const policy = { source: 'managed', origin: 'machine' } as const;
      const held = user ? '.claude/settings.json' : 'policy/managed-settings.json';
      if (!user) inputs.settingsRead().pass()({ ...policy, document: { ...helper, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' } });
      // The earlier read sees a newly configured user command or an explicit machine-file absence.
      // Its callback is the same one used for every real pre-launch and refresh file observation.
      const prior = inputs.settingsRead().pass();
      const deliver = () => prior(user ? { source: 'userSettings', document: helper } : { ...policy, document: undefined });
      const settings = Promise.withResolvers<unknown>();
      const finished = Promise.withResolvers<void>();
      const read = claudeCodeReportRead(() => ({
        async getSettings() {
          if (timing === 'during') deliver();
          if (user) return settings.promise;
          return { effective: {}, sources: [{ source: 'policySettings', policyOrigin: 'remote', settings: { env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Fixture: fixed' } } }] };
        },
        mcpServerStatus: async () => [],
      }), inputs, { ...hooks, read: () => finished.resolve() });
      await withSlowSettings(join(home, held), async (answer) => {
        if (timing === 'before') deliver();
        try {
          assert.equal(await learning.budget().wait(read), 'unfinished');
          assert.equal(observed(), user);
        } finally {
          settings.resolve(undefined);
          await answer({});
          await finished.promise;
        }
      });
    });
  }
}

function* orders(remaining: number[]): Generator<number[]> {
  if (!remaining.length) yield [];
  for (const next of remaining) {
    for (const rest of orders(remaining.filter((value) => value !== next))) yield [next, ...rest];
  }
}

test('a late drop-in clear applies only while the filename has remained present', () => {
  const report = { settingsSources: [{ source: 'policySettings', policyOrigin: 'remote', settings: {} }] };
  const name = 'one.json';
  // First listing and result, intervening listing, latest listing and result. A file always follows its own listing.
  for (const order of orders([0, 1, 2, 3, 4])) {
    if (order.indexOf(0) > order.indexOf(1) || order.indexOf(3) > order.indexOf(4)) continue;
    for (const removed of [false, true]) for (const acrossReads of [false, true]) for (const clear of [false, true]) {
      const inputs = createClaudeCodeProcessInputs({ env: {} }, () => undefined);
      const older = inputs.settingsRead();
      const first = older.pass(), middle = older.pass();
      const wait = new AbortController();
      const read = acrossReads ? inputs.settingsRead(wait.signal) : older;
      const last = read.pass();
      const original = Symbol(), current = Symbol();
      const helper = { customHeadersHelper: '/fixture/headers' };
      const empty = { customHeadersHelper: '' };
      last({ scan: current, base: { forceLoginGatewayUrl: 'https://gateway.fixture.invalid', ...(clear ? helper : empty) } });
      const events = [
        () => first({ scan: original, names: new Set([name]) }),
        () => first({ scan: original, name, fields: clear ? empty : helper, last: true }),
        () => middle({ scan: Symbol(), names: new Set(removed ? [] : [name]) }),
        () => last({ scan: current, names: new Set([name]) }),
        () => last({ scan: current, name, fields: empty, last: true }),
      ];
      const seen = new Set<number>();
      for (const index of order) {
        events[index]!();
        seen.add(index);
        const context = JSON.stringify({ order, index, removed, acrossReads, clear });
        const usePrior = seen.has(1) && !(removed && seen.has(2));
        const warns = !seen.has(4) && (usePrior ? !clear : clear);
        assert.equal(claudeCodeRotatingHeaders(read.files(true), report, {}), warns, context);
        assert.equal(read.files(false).length, seen.has(4) ? 1 : 0, context);
      }
      wait.abort('learned');
    }
  }
});

/** Two independent policy files, two passes of an older read and one of a newer read. */
test('settings observations in all 720 orders stay within the active read and its eligible predecessors', () => {
  const origins = ['machine', 'remote'] as const;
  let checked = 0;
  for (const order of orders([0, 1, 2, 3, 4, 5])) {
    const inputs = createClaudeCodeProcessInputs({ env: {} }, () => undefined);
    const first = new AbortController();
    const second = new AbortController();
    const older = inputs.settingsRead(first.signal);
    const newer = inputs.settingsRead(second.signal);
    // The older request starts its second pass after the newer request starts.
    const initial = older.pass();
    const fresh = newer.pass();
    const observe = [initial, older.pass(), fresh];
    const delivered = new Set<number>();
    for (const index of order) {
      const pass = Math.floor(index / 2);
      observe[pass]!({ source: 'managed', origin: origins[index % 2], document: pass === 1 ? undefined : { pass } });
      delivered.add(index);
      // A current file always wins, even if absent. Future reads cannot influence older reports.
      const check = (files: ReturnType<typeof older.files>, eligible: number[]) => {
        const expected: Record<string, unknown> = {};
        for (const candidate of eligible) {
          origins.forEach((origin, offset) => {
            if (delivered.has(candidate * 2 + offset)) expected[origin] = candidate === 1 ? 'absent' : candidate;
          });
        }
        assert.deepEqual(Object.fromEntries(files.map(({ origin, document }) => [origin, document?.pass ?? 'absent'])), expected);
      };
      check(older.files(false), [0, 1]);
      check(older.files(true), [0, 1]);
      check(newer.files(false), [2]);
      check(newer.files(true), [0, 1, 2]);
      check(inputs.settingsRead().files(true), [0, 1, 2]);
    }
    first.abort('learned');
    second.abort('unfinished');
    checked += 1;
  }
  assert.equal(checked, 720);
});

test('an ended wait keeps its deadline view while future reads take later observations', () => {
  const inputs = createClaudeCodeProcessInputs({ env: {} }, () => undefined);
  const pending = inputs.settingsRead().pass();
  const end = new AbortController();
  const prompt = inputs.settingsRead(end.signal);
  end.abort('unfinished');
  pending({ source: 'userSettings', document: { customHeadersHelper: '/fixture/late' } });
  assert.deepEqual(prompt.files(true), []);
  assert.equal(inputs.settingsRead().files(true).length, 1);
});
