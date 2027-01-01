// ------------------------------------------------------------------------------------------------
//                controlledSources.test.ts - Host-owned Claude resources across discovery, consent and startup
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import { ControlError } from '@agen-ai/provider-kit';

import { parseClaudeCodeControlReceipt } from '../src/index.js';
import { createClaudeCodeControlledProvider, type ClaudeCodeControlledProviderOptions } from '../src/node/controls/index.js';
import { fixture, keyAccount, loginAccount, model, sessionId, sourcePolicy } from './support/controlledSources.js';
import { temporaryDirectory } from './support/harness.js';
import { result } from './support/planPeer.js';
import { controlsIn, INITIALIZE, PEER_SESSION, peerUuid, readTraffic, userFramesIn } from './support/realPeer.js';
import { reply } from './support/reportPeer.js';

const policy = {
  settingSources: ['user', 'project', 'local'], strictMcpConfig: true, mcpServers: 'registered',
  plugins: 'registered', inlineSettings: 'registered', autoMemoryDirectory: 'registered', plansDirectory: 'registered',
} as const;
const layers = [
  { source: 'userSettings', settings: { language: 'English' } },
  { source: 'projectSettings', settings: { outputStyle: 'default' } },
  { source: 'localSettings', settings: { respectGitignore: true } },
];
type Launch = { argv: string[]; envNames: string[] };
type SettingsReport = { readonly sources: readonly unknown[]; readonly effective?: object };

async function registered(t: TestContext, login = true, probeSettings?: Record<string, unknown>) {
  const home = await temporaryDirectory(t);
  const config = join(home, 'config');
  const project = join(home, 'project', '.claude');
  const plugin = join(home, 'approved-plugin');
  const autoMemoryDirectory = join(home, 'private-memory');
  const plansDirectory = join(home, 'project', 'private-plans');
  const command = join(home, 'approved-tool');
  for (const path of [config, project, autoMemoryDirectory, plansDirectory, join(plugin, '.claude-plugin'), join(plugin, 'commands')]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  await writeFile(command, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await writeFile(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'approved-plugin' }), { mode: 0o600 });
  await writeFile(join(plugin, 'commands', 'review.md'), 'Describe your changes.', { mode: 0o600 });
  const paths = [join(config, 'settings.json'), join(project, 'settings.json'), join(project, 'settings.local.json')];
  const settingFiles = Object.fromEntries(await Promise.all(policy.settingSources.map(async (source, i) => {
    const text = JSON.stringify(layers[i]!.settings) + '\n';
    await writeFile(paths[i]!, text, { mode: 0o600 });
    return [source, createHash('sha256').update(text).digest('hex')] as const;
  })));
  const approvedSources = {
    ...(login && { settingFiles }), settings: { disableAllHooks: false }, plugins: [plugin], autoMemoryDirectory, plansDirectory,
    mcpServers: { review: { type: 'stdio', command, args: [] } },
  } as const;
  const elected = login ? policy : { ...policy, settingSources: [] } as const;
  let approval: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const f = await fixture(t, { home, login, settings: probeSettings, options: {
    sourcePolicy: elected, approvedSources, readApproval: () => approval,
  } });
  const settings = {
    ...approvedSources.settings, autoMemoryDirectory, plansDirectory: relative(f.workingDirectory, plansDirectory),
  };
  const active = login ? layers : [];
  const sources = [...active, { source: 'flagSettings', settings }, { source: 'policySettings', settings: {} }];
  const report = { sources, effective: { ...Object.assign({}, ...active.map(layer => layer.settings)), ...settings } };
  // Discovery and execution run in separate processes. Only the latter may see registered resources.
  const trial = async (initialize: object = { plugins_applied: true }, reports: readonly SettingsReport[] = [report]) => {
    const responses = {
      initialize: [reply('initialize', { ...INITIALIZE.response.response, account: login ? loginAccount : keyAccount, models: [model], ...initialize })],
      get_settings: reports.map(row => reply('settings', { ...row, applied: { effort: 'high' } })),
    };
    const peer = { responses, steps: [{ awaitUser: 'prompt' }, { write: {
      type: 'system', subtype: 'init', session_id: PEER_SESSION, uuid: peerUuid(300), user_message_uuids: ['prompt'],
      model: model.value, permissionMode: 'default', tools: [], mcp_servers: [
        { name: login ? 'review' : 'unregistered-server', status: 'connected' },
      ],
    } }, { write: result('prompt', 1) }] };
    await writeFile(f.executable.environment.SCRIPTED_CLAUDE_BEHAVIOR!, JSON.stringify({ peer }));
  };
  const discover = async () => {
    const discovery = await f.discover();
    assert.equal(discovery.kind, 'available', JSON.stringify(discovery));
    assert.deepEqual(discovery.menu.sourcePolicy, elected);
    return discovery;
  };
  const prepare = async () => {
    const discovery = await discover();
    const prepared = f.prepare(discovery, {}, ['pluginsApplied']);
    assert.equal(prepared.kind, 'ready', JSON.stringify(prepared));
    const { launch } = prepared;
    approval = launch.approval;
    const bindings: unknown[] = [];
    const open = async () => f.instance.adapter.createSession({
      sessionId, workingDirectory: f.workingDirectory, configuration: launch.sessionConfiguration,
      onBindingCreated(binding) { bindings.push(binding); },
    });
    const startTask = (session: Awaited<ReturnType<typeof open>>) => Array.fromAsync(session.startTurn({
      turnId: parseAgentTurnId('registered-input'), interactionMode: launch.interactionMode, parts: [{ type: 'text', text: 'Review.' }],
    }).outputs);
    const receipt = () => parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(launch.receipt())));
    return { discovery, launch, open, bindings, receipt, startTask };
  };
  return {
    ...f, discover, probe: f.discover, prepare, request: f.prepare, trial, report, home, plugin, paths, settings, approvedSources, elected,
    withdraw() { approval = null; },
    launches: () => readTraffic<Launch>(f.executable.log), traffic: () => readTraffic(f.executable.traffic),
  };
}

function sourceArguments({ argv }: Launch, expected: string) {
  assert.deepEqual(argv.filter(flag => flag.startsWith('--setting-sources')), ['--setting-sources=' + expected]);
  assert.deepEqual(argv.filter(flag => flag === '--strict-mcp-config'), ['--strict-mcp-config']);
}

function emptyDiscovery(launch: Launch) {
  sourceArguments(launch, '');
  assert.ok(launch.argv.includes('--no-session-persistence'));
  assert.equal(launch.argv.some(flag => /^--(?:settings|mcp-config|plugin-dir|await-initialize)/u.test(flag)), false);
}

async function approvedTrial(t: TestContext, login: boolean) {
  const f = await registered(t, login);
  const { discovery, launch, open, bindings, receipt, startTask } = await f.prepare();
  assert.equal(launch.proposal.runtime.route, login ? 'harness-login' : 'api-key');
  assert.deepEqual(launch.proposal.selection, { ...f.elected, model: model.value, effort: 'high' });
  await f.trial({ plugins_applied: true, hooks_applied: false });
  const session = await open();
  assert.equal(bindings.length, 1);
  const events = await startTask(session);
  assert.deepEqual(events.flatMap(o => o.kind === 'event' && o.event.type === 'turn.completed' ? [o.event.payload.outcome] : []), ['completed']);
  await session.close({ reason: 'shutdown' });
  await f.dispose();

  const launches = await f.launches();
  assert.equal(launches.length, 2);
  emptyDiscovery(launches[0]!);
  sourceArguments(launches[1]!, login ? 'user,project,local' : '');
  assert.ok(launches.every(row => row.envNames.includes('ANTHROPIC_API_KEY') === !login));
  const { argv } = launches[1]!;
  for (const [flag, expected] of [['--mcp-config', { mcpServers: f.approvedSources.mcpServers }], ['--settings', f.settings]] as const) {
    assert.deepEqual(argv.filter(arg => arg.startsWith(flag)), [flag]);
    assert.deepEqual(JSON.parse(argv[argv.indexOf(flag) + 1]!), expected);
  }
  assert.ok(argv.includes('--await-initialize'));
  assert.equal(argv.some(arg => arg.startsWith('--plugin-dir')), false);
  const traffic = await f.traffic();
  assert.equal(userFramesIn(traffic).length, 1);
  assert.deepEqual(controlsIn(traffic, 'initialize').map(request => request.plugins), [
    undefined, [{ type: 'local', path: f.plugin, skipMcpDiscovery: true }],
  ]);
  const final = receipt();
  assert.deepEqual([final.send, final.cleanup], ['settled', 'confirmed']);
  assert.deepEqual(final.observations.flatMap(fact => fact.kind === 'reported' && fact.field === 'mcpStatus' ? [fact.value] : []),
    [{ statuses: login ? ['connected'] : [], partial: !login }]);
  assert.ok(final.observations.some(fact => fact.kind === 'reported' && fact.field === 'pluginsApplied'
    && fact.timing === 'before_input' && fact.source === 'initialize' && fact.value === true));
  assert.ok(final.observations.some(fact => fact.kind === 'reported' && fact.field === 'hooksApplied'
    && fact.timing === 'before_input' && fact.source === 'initialize' && fact.value === false));
  for (const field of ['inlineSettings', 'plugins', 'mcpServers', 'autoMemoryDirectory', 'plansDirectory'] as const) {
    assert.equal(final.fields.find(row => row.field === field)?.outcome, 'unavailable');
    assert.ok(final.observations.some(fact => fact.kind === 'sent' && fact.field === field && fact.value === 'registered'));
  }
  assert.equal(JSON.stringify(final).includes(f.home), false);
  const portable = JSON.stringify([discovery, launch.proposal, final]);
  for (const value of ['approved-tool', 'approved-plugin', 'private-memory', 'private-plans', 'disableAllHooks',
    ...Object.values(f.approvedSources.settingFiles ?? {})]) {
    assert.equal(portable.includes(value), false);
  }
}

test('concurrent routes keep discovery empty and isolate their own settings, plugins and strict MCP map', async t => {
  await Promise.all([approvedTrial(t, true), approvedTrial(t, false)]);
});

test('managed policy stays distinct when optional flag and effective reports are absent', async t => {
  const f = await registered(t);
  const { open, startTask, receipt } = await f.prepare();
  const managed = { source: 'policySettings', settings: { plansDirectory: 'managed-plans' } };
  await f.trial(undefined, [{ sources: [...layers, managed] }]);
  const session = await open();
  await startTask(session);
  await session.close({ reason: 'shutdown' });
  await f.dispose();
  assert.equal(userFramesIn(await f.traffic()).length, 1);
  const final = receipt();
  assert.equal(final.send, 'settled');
  assert.equal(final.fields.find(row => row.field === 'plansDirectory')?.outcome, 'unavailable');
  assert.equal(JSON.stringify(final).includes('managed-plans'), false);
});

for (const source of ['flagSettings', 'effective']) {
  for (const phase of ['startup', 'pre-input']) {
    test(`a conflicting ${source} path at ${phase} refuses the Task without publishing paths`, async t => {
      const f = await registered(t);
      const { open, startTask, receipt, bindings } = await f.prepare();
      const { effective, sources } = f.report;
      const changed = source === 'flagSettings'
        ? { effective, sources: sources.map(row => row.source === source
          ? { source, settings: { ...f.settings, plansDirectory: 'unapproved-plans' } } : row) }
        : { sources, effective: { ...effective, autoMemoryDirectory: join(f.home, 'unapproved-memory') } };
      const field = source === 'flagSettings' ? 'plansDirectory' : 'autoMemoryDirectory';
      const mismatch = (error: unknown) => error instanceof ControlError && error.reason.code === 'mismatch'
        && error.reason.field === field && error.reason.phase === (phase === 'startup' ? 'open' : 'send');
      await f.trial(undefined, phase === 'startup' ? [changed] : [f.report, changed]);
      if (phase === 'startup') {
        await assert.rejects(open, mismatch);
        assert.deepEqual(bindings, []);
      } else {
        const session = await open();
        await assert.rejects(startTask(session), mismatch);
        await session.close({ reason: 'shutdown' });
      }
      await f.dispose();
      assert.deepEqual(userFramesIn(await f.traffic()), []);
      const final = receipt();
      assert.deepEqual([final.send, final.cleanup], ['refused', 'confirmed']);
      const portable = JSON.stringify(final);
      assert.ok(!portable.includes(f.home) && !/unapproved-|private-plans|private-memory/u.test(portable));
    });
  }
}

test('preapproval for a session cannot authorize even one filesystem setting during discovery', async t => {
  const f = await registered(t, true, { effective: layers[1]!.settings, sources: [layers[1]] });
  const rejected = await f.probe();
  assert.equal(rejected.kind, 'unavailable');
  assert.equal(rejected.reason.code, 'mismatch');
  const launches = await f.launches();
  assert.equal(launches.length, 1);
  emptyDiscovery(launches[0]!);
  assert.deepEqual(userFramesIn(await f.traffic()), []);
});

test('consent cannot substitute a different source order, omit MCP or reuse a file changed since discovery', async t => {
  const f = await registered(t);
  const discovery = await f.discover();
  for (const change of [
    { settingSources: ['local', 'project', 'user'] }, { settingSources: [] }, { mcpServers: 'empty' },
  ] as const) {
    assert.equal(f.request(discovery, change).kind, 'rejected');
  }
  for (const field of ['autoMemoryDirectory', 'plansDirectory', 'inlineSettings', 'mcpServers'] as const) {
    assert.equal(f.request(discovery, {}, [field]).kind, 'rejected');
  }
  await writeFile(f.paths[1]!, JSON.stringify({ outputStyle: 'Learning' }));
  const changed = f.request(discovery);
  assert.equal(changed.kind, 'rejected');
  assert.equal(changed.reason.code, 'stale');
  assert.equal((await f.launches()).length, 1);
  assert.deepEqual(userFramesIn(await f.traffic()), []);
});

test('an API key rejects filesystem layers before any child runs and keeps both queries explicitly empty', async t => {
  let approved: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const f = await fixture(t, { options: { readApproval: () => approved } });
  for (const layer of policy.settingSources) {
    assert.throws(() => createClaudeCodeControlledProvider({
      ...f.options, sourcePolicy: { ...sourcePolicy, settingSources: [layer] },
      approvedSources: { settingFiles: { [layer]: '0'.repeat(64) } },
    }), TypeError);
  }
  assert.deepEqual(await f.commands(), []);
  const discovery = await f.discover();
  assert.equal(discovery.kind, 'available');
  for (const layer of policy.settingSources) {
    assert.equal(f.prepare(discovery, { settingSources: [layer] }).kind, 'rejected');
  }
  const prepared = f.prepare(discovery);
  assert.equal(prepared.kind, 'ready');
  approved = prepared.launch.approval;
  const session = await f.instance.adapter.createSession({
    sessionId, workingDirectory: f.workingDirectory, configuration: prepared.launch.sessionConfiguration, onBindingCreated() {},
  });
  await session.close({ reason: 'shutdown' });
  await f.dispose();
  const launches = await readTraffic<Launch>(f.executable.log);
  assert.equal(launches.length, 2);
  emptyDiscovery(launches[0]!);
  for (const launch of launches) {
    sourceArguments(launch, '');
    assert.ok(launch.envNames.includes('ANTHROPIC_API_KEY'));
  }
  assert.deepEqual(userFramesIn(await readTraffic(f.executable.traffic)), []);
});

for (const [description, initialize, sources] of [
  ['omitted plugin report', {}], ['inactive plugin', { plugins_applied: false }],
  ['invalid plugin report', { plugins_applied: 'true' }],
  ['unapproved project settings', { plugins_applied: true }, [layers[0], { source: 'projectSettings', settings: { env: {} } }, layers[2]]],
  ['missing local layer', { plugins_applied: true }, layers.slice(0, 2)],
  ['duplicate project layer', { plugins_applied: true }, [...layers, layers[1]]],
  ['unapproved layer', { plugins_applied: true }, [...layers, { source: 'otherSettings', settings: {} }]],
] as const) {
  test(`a contradictory startup prevents a binding and input — ${description}`, async t => {
    const f = await registered(t);
    const { open, bindings, receipt } = await f.prepare();
    await f.trial(initialize, sources && [{ ...f.report, sources }]);
    await assert.rejects(open);
    await f.dispose();
    assert.deepEqual(bindings, []);
    assert.equal((await f.launches()).length, 2);
    assert.deepEqual(userFramesIn(await f.traffic()), []);
    const final = receipt();
    assert.deepEqual([final.send, final.cleanup], ['refused', 'confirmed']);
    const applied = 'plugins_applied' in initialize ? initialize.plugins_applied : undefined;
    assert.deepEqual(final.observations.flatMap(fact => fact.kind === 'reported' && fact.field === 'pluginsApplied'
      ? [fact.value] : []), typeof applied === 'boolean' ? [applied] : []);
    assert.equal(JSON.stringify(final).includes(f.home), false);
  });
}

for (const drift of ['memory replaced', 'plans redirected', 'plugin file replaced', 'same settings in a new file',
  'MCP command replaced', 'consent withdrawn']) {
  test(`an approved registration is rechecked before spawning — ${drift}`, async t => {
    const f = await registered(t);
    const { open, bindings, receipt } = await f.prepare();
    await f.trial();
    if (drift === 'consent withdrawn') f.withdraw();
    else if (drift === 'memory replaced') {
      const path = f.approvedSources.autoMemoryDirectory;
      await rename(path, path + '.prior');
      await mkdir(path, { mode: 0o700 });
    } else if (drift === 'plans redirected') {
      const path = f.approvedSources.plansDirectory;
      await rename(path, path + '.prior');
      await symlink(path + '.prior', path);
    } else {
      const path = drift === 'plugin file replaced' ? join(f.plugin, 'commands', 'review.md')
        : drift === 'MCP command replaced' ? f.approvedSources.mcpServers.review.command : f.paths[1]!;
      await rename(path, join(f.home, 'prior'));
      await writeFile(path, await readFile(join(f.home, 'prior')), { mode: drift === 'MCP command replaced' ? 0o700 : 0o600 });
    }
    await assert.rejects(open);
    await f.dispose();
    assert.deepEqual(bindings, []);
    assert.equal((await f.launches()).length, 1);
    assert.deepEqual(userFramesIn(await f.traffic()), []);
    assert.equal(receipt().send, 'refused');
  });
}

for (const [drift, code] of [['report changed', 'incomplete'], ['altered layer', 'mismatch'], ['consent withdrawn', 'denied'], ['content changed', 'stale']] as const) {
  test(`final source checks still fence the first prompt — ${drift}`, async t => {
    const f = await registered(t);
    const { open, startTask, receipt } = await f.prepare();
    const { sources } = f.report;
    const finalSources = drift === 'report changed' ? sources.slice(1)
      : drift === 'altered layer' ? [{ source: 'userSettings', settings: { language: 'Spanish' } }, ...sources.slice(1)]
        : sources;
    await f.trial(undefined, [f.report, { ...f.report, sources: finalSources }]);
    const session = await open();
    if (drift === 'consent withdrawn') f.withdraw();
    if (drift === 'content changed') await writeFile(f.paths[0]!, JSON.stringify({ language: 'French' }));
    await assert.rejects(startTask(session), error => error instanceof ControlError && error.reason.code === code);
    await session.close({ reason: 'shutdown' });
    await f.dispose();
    assert.deepEqual(userFramesIn(await f.traffic()), []);
    const final = receipt();
    assert.deepEqual([final.send, final.cleanup], ['refused', 'confirmed']);
  });
}
