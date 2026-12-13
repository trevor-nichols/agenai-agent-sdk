// ------------------------------------------------------------------------------------------------
//                credentialArrivalReader.test.ts - One reader, run as each of Claude Code's replies arrives
// ------------------------------------------------------------------------------------------------
// The provider's reader runs on each arrival (the status reply, the settings reply, its file reads) over what has arrived so far,
// with the classification and encoders of the full read. What every input it depends on has supplied is learned at once: an
// effective hook's literal header, the msal spelling of an Azure secret the settings set, an identity provider's Basic once its
// issuer's stored secret is read. What an unread input decides waits for it: a managed header's reference to a launch value the
// global configuration may override is never expanded with the launch environment alone.

import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { createClaudeCodeCredentialGuard } from '../src/node/credentials.js';
import { claudeCodeLearnedText, type ClaudeCodeLearnedValue } from '../src/node/credentialVariables.js';
import { createClaudeCodeProcessReporter } from '../src/node/diagnostics.js';
import { ClaudeCodeSecureStores, createClaudeCodeProcessInputs } from '../src/node/processInputs.js';
import { claudeCodeReportRead } from '../src/node/reportLearning.js';
import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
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
