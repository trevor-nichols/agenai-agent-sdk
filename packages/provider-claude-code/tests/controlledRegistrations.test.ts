// ------------------------------------------------------------------------------------------------
//                controlledRegistrations.test.ts - Private source authority, content and path drift
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync, chmodSync, linkSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ControlError } from '@agen-ai/provider-kit';

import type { ClaudeCodeControlSourcePolicy } from '../src/controlTypes.js';
import type { ClaudeCodeApprovedSources } from '../src/node/controls/registrationTypes.js';
import { bindClaudeCodeSources, snapshotClaudeCodeSources } from '../src/node/controls/registrations.js';
import { emptyClaudeCodePolicy as empty } from '../src/node/controls/sourcePolicy.js';
import { temporaryDirectory } from './support/harness.js';

const digest = (body: string | Buffer) => createHash('sha256').update(body).digest('hex');
const inline = { ...empty, inlineSettings: 'registered' } as const;
const registered = { ...empty, mcpServers: 'registered' } as const;
const project = { ...empty, settingSources: ['project'] } as const;
const denied = (error: unknown) => error instanceof ControlError && error.reason.code === 'denied';
const stale = (error: unknown) => error instanceof ControlError && error.reason.code === 'stale';

function approve(approvedSources: ClaudeCodeApprovedSources, policy: ClaudeCodeControlSourcePolicy) {
  const sources = snapshotClaudeCodeSources({ approvedSources }, policy, 'harness-login');
  assert.ok(sources);
  return sources;
}

async function fixture(t: TestContext) {
  const root = await temporaryDirectory(t);
  const home = join(root, 'home');
  const workingDirectory = join(root, 'checkout');
  const configDir = join(home, 'config');
  const paths = { workingDirectory, home, configDir };
  const autoMemoryDirectory = join(root, 'private-memory');
  const plansDirectory = join(workingDirectory, 'docs', 'private-plans');
  const plugin = join(root, 'private-plugin');
  const manifest = join(plugin, '.claude-plugin', 'plugin.json');
  const markdown = join(plugin, 'commands', 'review.md');
  const command = join(root, 'private-command');
  const layer = join(workingDirectory, '.claude', 'settings.json');
  for (const path of [configDir, join(workingDirectory, '.claude'), autoMemoryDirectory, plansDirectory,
    join(plugin, '.claude-plugin'), join(plugin, 'commands')]) mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(workingDirectory, 0o755);
  writeFileSync(command, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  writeFileSync(manifest, JSON.stringify({ name: 'approved-plugin' }), { mode: 0o600 });
  writeFileSync(markdown, '---\ndescription: Review changes\n---\nReview selected files.', { mode: 0o600 });
  const bind = (sources: ClaudeCodeApprovedSources, policy: ClaudeCodeControlSourcePolicy) =>
    bindClaudeCodeSources(approve(sources, policy), paths);
  return { paths, layer, plugin, command, markdown, manifest, autoMemoryDirectory, plansDirectory, bind };
}

test('policy exactly determines registrations, and key sessions never acquire a file layer', () => {
  const settingFiles = { project: digest('{}') };
  for (const route of ['api-key', 'harness-login'] as const) {
    assert.equal(snapshotClaudeCodeSources({}, empty, route), undefined);
    assert.throws(() => snapshotClaudeCodeSources({}, project, route), TypeError);
    assert.throws(() => snapshotClaudeCodeSources({ approvedSources: { settingFiles } }, empty, route), TypeError);
    assert.throws(() => snapshotClaudeCodeSources({}, registered, route), TypeError);
    assert.throws(() => snapshotClaudeCodeSources({ approvedSources: {} }, empty, route), TypeError);
    assert.ok(snapshotClaudeCodeSources({ approvedSources: { settings: { respectGitignore: false } } }, inline, route));
  }
  assert.throws(() => snapshotClaudeCodeSources({ approvedSources: { settingFiles } }, project, 'api-key'), TypeError);
  assert.throws(() => approve({ settingFiles: { local: settingFiles.project } }, project), TypeError);
  assert.throws(() => approve({ settingFiles: { ...settingFiles, local: digest('{}') } }, project), TypeError);
  assert.throws(() => approve({ settingFiles: { project: 'wrong' } }, project), TypeError);
  assert.throws(() => approve({ settingFiles }, { ...project, settingSources: ['project', 'project'] }), TypeError);
});

test('nested registrations are immutable and reject accessors, unknown fields, secret arguments and shell hooks', () => {
  const args = ['one'];
  const input = { mcpServers: { approved: { type: 'stdio' as const, command: '/usr/bin/true', args } } };
  const source = approve(input, registered);
  args[0] = 'two';
  assert.deepEqual(source.mcpServers?.approved?.args, ['one']);
  assert.ok(Object.isFrozen(source.mcpServers?.approved?.args));
  let reads = 0;
  assert.throws(() => snapshotClaudeCodeSources({
    get approvedSources() { reads++; return input; },
  }, registered, 'api-key'), TypeError);
  assert.throws(() => approve({ settings: { get language() { reads++; return 'private'; } } }, inline), TypeError);
  assert.equal(reads, 0);
  for (const invalid of [
    { ...input, unknown: 'private' }, { mcpServers: {} }, { mcpServers: { bad: { type: 'http', url: 'https://private.invalid' } } },
    ...[{ command: 'relative' }, { command: '/private/../relative' }, { args: ['--api-key', 'private'] },
      { args: ['${UNBOUND}'] }, { env: { NAME: 'private' } }].map(change => ({
      mcpServers: { approved: { ...input.mcpServers.approved, ...change } },
    })),
  ]) {
    assert.throws(() => approve(invalid as ClaudeCodeApprovedSources, registered), error =>
      error instanceof TypeError && !error.message.includes('private'));
  }
  const command = { type: 'command', command: '/usr/bin/true', args: [] };
  for (const hook of [{ ...command, args: undefined }, { type: 'command', command: '/usr/bin/true' },
    { ...command, command: '/bin/sh' }, { ...command, command: '/bin/true; echo private' }, { ...command, type: 'http' }]) {
    assert.throws(() => approve({ settings: { hooks: { SessionStart: [{ hooks: [hook] }] } } } as ClaudeCodeApprovedSources, inline), TypeError);
  }
  for (const settings of [{}, { hooks: {} }, { env: {} }, { disableAllHooks: true, hooks: { Stop: [{ hooks: [command] }] } }]) {
    assert.throws(() => approve({ settings } as ClaudeCodeApprovedSources, inline), TypeError);
  }
});

test('signed-in settings require exact bytes, a passive object and a single writer per key', async t => {
  const { layer, bind, paths } = await fixture(t);
  const body = '{"language":"English","$schema":"https://example.invalid/schema"}\n';
  writeFileSync(layer, body);
  const settingFiles = { project: digest(body) };
  const check = bind({ settingFiles }, project);
  check();
  assert.ok(Object.isFrozen(check));
  assert.equal(check.matchesLayer('projectSettings', { language: 'English' }), true);
  assert.equal(check.matchesLayer('projectSettings', JSON.parse(body)), true);
  for (const reported of [null, [], {}, { language: 'French' }, { language: 'English', extra: true },
    { language: 'English', $schema: 'https://other.invalid/schema' }]) {
    assert.equal(check.matchesLayer('projectSettings', reported), false);
  }
  for (const source of ['project', 'userSettings', 'localSettings', 'managedSettings']) {
    assert.equal(check.matchesLayer(source, { language: 'English' }), false);
  }
  assert.throws(() => bind({ settingFiles: { project: digest(body.trim()) } }, project), denied);
  assert.throws(() => bind({ settingFiles, settings: { language: 'English' } }, { ...inline, settingSources: ['project'] }), denied);
  writeFileSync(join(paths.configDir, 'settings.json'), body);
  assert.throws(() => bind({ settingFiles: { ...settingFiles, user: digest(body) } },
    { ...project, settingSources: ['user', 'project'] }), denied);
  renameSync(layer, layer + '.old');
  writeFileSync(layer, body);
  assert.throws(check, stale);
  for (const invalid of ['[]', 'null', '{"language":"one","langu\\u0061ge":"two"}', '{"hooks":{}}',
    '{"apiKeyHelper":"private"}', '{"customHeadersHelper":"private"}', '{"permissions":{"defaultMode":"plan"}}',
    '{"enabledPlugins":{}}', '{"env":{}}', '{}'.padEnd(65_537), Buffer.from([0xff])]) {
    writeFileSync(layer, invalid);
    assert.throws(() => bind({ settingFiles: { project: digest(invalid) } }, project), denied);
  }
  writeFileSync(layer, '{}');
  const blank = bind({ settingFiles: { project: digest('{}') } }, project);
  assert.equal(blank.matchesLayer('projectSettings', {}), true);
  assert.equal(blank.matchesLayer('projectSettings', { $schema: 'extra' }), false);
  appendFileSync(layer, ' ');
  assert.throws(blank, stale);
});

test('layer readback compares only the original private snapshot, without borrowing another source or rereading disk', async t => {
  const { paths, layer, bind } = await fixture(t);
  const userFile = join(paths.configDir, 'settings.json');
  const localFile = join(paths.workingDirectory, '.claude', 'settings.local.json');
  const user = '{"language":"English"}';
  const local = '{"respectGitignore":false}';
  writeFileSync(userFile, user);
  writeFileSync(localFile, local);
  const check = bind({ settingFiles: { user: digest(user), local: digest(local) } }, { ...empty, settingSources: ['local', 'user'] });
  assert.ok(check.matchesLayer('localSettings', { respectGitignore: false }));
  assert.equal(check.matchesLayer('userSettings', { respectGitignore: false }), false);
  assert.equal(check.matchesLayer('projectSettings', {}), false);
  let invoked = false;
  assert.equal(check.matchesLayer('userSettings', { get language() { invoked = true; return 'English'; } }), false);
  assert.equal(invoked, false);
  renameSync(userFile, layer);
  writeFileSync(userFile, '{"language":"French"}');
  assert.throws(check, stale);
  assert.equal(check.matchesLayer('userSettings', { language: 'English' }), true);
  assert.equal(check.matchesLayer('userSettings', { language: 'French' }), false);
});

test('text plugin approval fences the entire tree, including file additions, links and executable declarations', async t => {
  const { plugin, markdown, manifest, bind } = await fixture(t);
  const open = () => bind({ plugins: [plugin] }, { ...empty, plugins: 'registered' });
  const check = open();
  check();
  appendFileSync(markdown, 'Changed');
  assert.throws(check, stale);
  const added = open();
  const addition = join(plugin, 'commands', 'more.md');
  writeFileSync(addition, 'More');
  assert.throws(added, stale);
  unlinkSync(addition);
  linkSync(markdown, addition);
  assert.throws(open, denied);
  unlinkSync(addition);
  symlinkSync(markdown, addition);
  assert.throws(open, denied);
  unlinkSync(addition);
  for (const invalid of ['---\nhooks: []\n---\nReview', '---\ndescription: !tag dynamic\n---\nReview',
    '!`date`', ' '.repeat(65_537), Buffer.from([0xff])]) {
    writeFileSync(markdown, invalid);
    assert.throws(open, denied);
  }
  writeFileSync(markdown, 'Review.');
  writeFileSync(manifest, '{"name":"approved-plugin","hooks":"./unexpected.json"}');
  assert.throws(open, denied);
});

test('owned private paths admit native writes while rejecting aliases, containment and replacements', async t => {
  const { bind, autoMemoryDirectory, plansDirectory, paths, plugin } = await fixture(t);
  const policy = { ...empty, autoMemoryDirectory: 'registered', plansDirectory: 'registered' } as const;
  const source = { autoMemoryDirectory, plansDirectory };
  const check = bind(source, policy);
  writeFileSync(join(autoMemoryDirectory, 'MEMORY.md'), 'app-owned');
  writeFileSync(join(plansDirectory, 'plan.md'), 'app-owned');
  check();
  const cwd = paths.workingDirectory;
  const outside = join(paths.home, 'external-plans');
  const config = join(cwd, '.claude', 'private-plans');
  const local = join(cwd, 'private-state');
  const backslash = join(cwd, 'docs\\plans');
  for (const dir of [outside, config, local, backslash]) mkdirSync(dir, { mode: 0o700 });
  const alias = join(cwd, 'alias');
  const escaped = join(cwd, 'outside');
  symlinkSync(join(cwd, 'docs'), alias);
  symlinkSync(outside, escaped);
  // A private checkout root is still not a plan directory.
  chmodSync(cwd, 0o700);
  for (const path of [outside, cwd, config, backslash, join(alias, 'private-plans'), escaped, autoMemoryDirectory, paths.configDir, paths.home]) {
    assert.throws(() => bind({ ...source, plansDirectory: path }, policy), denied);
  }
  assert.throws(() => bind({ ...source, autoMemoryDirectory: local }, policy), denied);
  assert.throws(() => bind({ ...source, plugins: [plugin], autoMemoryDirectory: plugin }, { ...policy, plugins: 'registered' }), denied);
  const approved = approve(source, policy);
  for (const reserved of ['home', 'configDir'] as const) {
    assert.throws(() => bindClaudeCodeSources(approved, { ...paths, [reserved]: join(cwd, 'docs') }), denied);
  }
  check();
  chmodSync(plansDirectory, 0o755);
  assert.throws(check, stale);
  chmodSync(plansDirectory, 0o700);
  assert.throws(check, stale);
  const second = bind(source, policy);
  renameSync(autoMemoryDirectory, autoMemoryDirectory + '.old');
  mkdirSync(autoMemoryDirectory, { mode: 0o700 });
  assert.throws(second, stale);
  const third = bind(source, policy);
  renameSync(plansDirectory, plansDirectory + '.old');
  symlinkSync(plansDirectory + '.old', plansDirectory);
  assert.throws(third, stale);
});

test('MCP and command hooks bind their executable before use and never surface filesystem paths', async t => {
  const { command, bind } = await fixture(t);
  const server = { type: 'stdio', command, args: [] } as const;
  const hook = { type: 'command', command, args: [] } as const;
  const mcp = bind({ mcpServers: { approved: server } }, registered);
  const commandHook = bind({ settings: { hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [hook] }] } } }, inline);
  mcp();
  commandHook();
  renameSync(command, command + '.old');
  writeFileSync(command, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  assert.throws(mcp, stale);
  assert.throws(commandHook, stale);
  unlinkSync(command);
  assert.throws(() => bind({ mcpServers: { approved: server } }, registered), error =>
    denied(error) && !JSON.stringify(error).includes(command) && !String(error).includes(command));
  symlinkSync(command + '.old', command);
  assert.throws(() => bind({ mcpServers: { approved: server } }, registered), denied);
});
