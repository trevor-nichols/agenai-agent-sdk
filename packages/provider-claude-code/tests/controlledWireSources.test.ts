// ------------------------------------------------------------------------------------------------
//                controlledWireSources.test.ts - Private Claude transports at the installed SDK boundary
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import test, { type TestContext } from 'node:test';

import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { writeScriptedClaudeCodeExecutable } from '@agen-ai/provider-claude-code/testing';
import { ControlError, createControlReceipt } from '@agen-ai/provider-kit';
import * as sdk from '@anthropic-ai/claude-agent-sdk';

import { claudeCodeControlSchema, parseClaudeCodeControlReceipt } from '../src/controlReceipt.js';
import { claudeCodeControlFields, type ClaudeCodeControlSelection } from '../src/controlTypes.js';
import { applyClaudeCodeControls, verifyClaudeCodeDelivery } from '../src/node/controls/options.js';
import type { ClaudeCodeApprovedSources } from '../src/node/controls/registrationTypes.js';
import type { ClaudeCodeControlRuntime } from '../src/node/controls/runtime.js';
import { inspectClaudeCodeInitializeWrite, inspectClaudeCodeSources } from '../src/node/controls/sourceWire.js';
import { createClaudeCodeQueryOptions } from '../src/node/queryOptions.js';
import type { ClaudeAgentSdkModule, ClaudeCodeSpawnOptions } from '../src/node/sdk/contracts.js';
import { openClaudeCodeConnection } from '../src/node/session/native.js';
import { temporaryDirectory } from './support/harness.js';
import { alive } from './support/peer.js';
import { controlsIn, readTraffic, userFramesIn } from './support/realPeer.js';
import { reply } from './support/reportPeer.js';

const choice = {
  model: 'claude-sonnet-4-6', settingSources: ['project', 'user', 'local'], strictMcpConfig: true,
  mcpServers: 'registered', plugins: 'registered', inlineSettings: 'registered', autoMemoryDirectory: 'registered',
  plansDirectory: 'registered', autoMemoryEnabled: true, compaction: 'auto', fastMode: false,
} as const satisfies ClaudeCodeControlSelection;

const argvFacts = [
  ['queryOptions.model', choice.model], ['queryOptions.settingSources', choice.settingSources],
  ['queryOptions.strictMcpConfig', true], ['queryOptions.mcpServers', 'registered'],
  ['queryOptions.settings', 'registered'], ['queryOptions.settings.autoMemoryDirectory', 'registered'],
  ['queryOptions.settings.plansDirectory', 'registered'], ['queryOptions.autoMemoryEnabled', true],
  ['queryOptions.compaction', 'auto'], ['queryOptions.fastMode', false],
];
const pluginFact = ['queryOptions.plugins', 'registered'];

function replay(control: ClaudeCodeControlRuntime) {
  const receipt = parseClaudeCodeControlReceipt(control.observer.receipt());
  assert.doesNotMatch(JSON.stringify(receipt), /private|aaaaaaa|bbbbbbb|ccccccc/u);
  return receipt.observations.map(entry => {
    if (entry.kind === 'sent') return [entry.destination, entry.value];
    if (entry.kind === 'reported') return [entry.field, entry.source, entry.value];
    return assert.fail('Unexpected startup observation');
  });
}

// The peer records the bytes it actually receives. It only answers control requests.
async function fixture(t: TestContext, ack: Record<string, unknown> = { plugins_applied: true },
  selection: ClaudeCodeControlSelection = choice) {
  const home = await temporaryDirectory(t);
  const cwd = join(home, 'project');
  const plansDirectory = join(cwd, 'private-plans', 'review here');
  await mkdir(plansDirectory, { recursive: true, mode: 0o700 });
  const executable = await writeScriptedClaudeCodeExecutable(home, {
    peer: { responses: { initialize: [reply('initialize', ack)] }, steps: [] },
  });
  const launches = () => readTraffic<{ argv: string[] }>(executable.log);
  const traffic = () => readTraffic(executable.traffic);
  const sources: ClaudeCodeApprovedSources = {
    settingFiles: { user: 'a'.repeat(64), project: 'b'.repeat(64), local: 'c'.repeat(64) },
    settings: {
      language: 'private-language', respectGitignore: false,
      hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: join(cwd, 'private-hook'), args: [] }] }] },
    },
    plugins: [join(home, 'private-plugin one'), join(home, 'private-plugin two')],
    autoMemoryDirectory: join(home, 'private-memory'), plansDirectory,
    mcpServers: { private_server: { type: 'stdio', command: join(cwd, 'private-server'), args: ['private arg', '--json'] } },
  };
  const observer = createControlReceipt(claudeCodeControlSchema, {
    runtime: { version: 'test', route: 'harness-login' }, launchId: randomUUID(), proposalRevision: 'test', selection,
  });
  const control: ClaudeCodeControlRuntime = {
    selection, sessionId: parseAgentSessionId('controlled-wire'), observer, approvedSources: sources,
    workingDirectory: cwd, nativeSessionId: randomUUID(), executableVersion: 'test', expiresAtMs: Date.now() + 10_000,
    menu: { version: 1, fields: claudeCodeControlFields, permissionModes: [], exclusions: [], models: [] },
    check: () => undefined, guard: check => check(), checkAccount: () => undefined, reserveSend: () => assert.fail(),
  };
  const base = createClaudeCodeQueryOptions({
    cwd, opening: { kind: 'create', sessionId: control.nativeSessionId }, pathToClaudeCodeExecutable: executable.path,
    env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: process.env.PATH!, ...executable.environment },
    abortController: new AbortController(), stderr: () => undefined,
    prompts: {
      canUseTool: async () => assert.fail(), onElicitation: async () => assert.fail(),
      onUserDialog: async () => assert.fail(), supportedDialogKinds: ['auto_mode_server_fallback'],
    },
  });
  const options = applyClaudeCodeControls(base, control);
  const open = (peer: ClaudeAgentSdkModule = sdk) =>
    openClaudeCodeConnection({ sdk: peer, control, options, signal: AbortSignal.timeout(5_000) });
  return { control, options, launches, traffic, open, sources, base };
}

test('the installed SDK sends registered sources once on their approved transports and keeps receipt values opaque', async t => {
  const { control, options, launches, traffic, open, sources } = await fixture(t);
  assert.ok(Object.isFrozen(options.plugins) && options.plugins?.every(Object.isFrozen));
  const connection = await open();
  try {
    const [{ argv: args } = {}] = await launches();
    assert.deepEqual(args, [
      '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
      '--model=claude-sonnet-4-6', '--permission-prompt-tool=stdio',
      '--mcp-config', JSON.stringify({ mcpServers: sources.mcpServers }),
      '--setting-sources=project,user,local', '--strict-mcp-config', '--include-hook-events', '--include-partial-messages',
      '--await-initialize', `--session-id=${control.nativeSessionId}`, '--settings', JSON.stringify({
        ...sources.settings, autoMemoryDirectory: sources.autoMemoryDirectory, plansDirectory: 'private-plans/review here',
        autoMemoryEnabled: true, autoCompactEnabled: true, fastMode: false,
      }),
    ]);
    assert.deepEqual(controlsIn(await traffic(), 'initialize'), [{
      subtype: 'initialize', forwardSubagentText: true, supportedDialogKinds: ['auto_mode_server_fallback'],
      plugins: sources.plugins!.map(path => ({ type: 'local', path, skipMcpDiscovery: true })),
    }]);
    assert.deepEqual(replay(control), [...argvFacts, pluginFact, ['pluginsApplied', 'initialize', true]]);
    await connection.query.mcpServerStatus();
    assert.equal(controlsIn(await traffic(), 'mcp_status').length, 1);
    assert.deepEqual(userFramesIn(await traffic()), []);
  } finally {
    assert.equal(await connection.close(), true);
  }
});

test('source registration drift, duplicate flags and alternate transports are refused before spawning', async t => {
  const f = await fixture(t);
  const cwd = f.control.workingDirectory;
  for (const plansDirectory of [
    cwd, join(cwd, '..'), cwd + '-sibling', cwd + '/nested/../plans', cwd + '/plans\\other', cwd + '/C:/plans',
  ]) {
    const control = { ...f.control, approvedSources: { ...f.sources, plansDirectory } };
    const options = applyClaudeCodeControls(f.base, control);
    await assert.rejects(openClaudeCodeConnection({ sdk, control, options }),
      (error: unknown) => error instanceof ControlError && error.reason.field === 'plansDirectory');
  }
  assert.deepEqual(await f.launches(), []);
  assert.deepEqual(replay(f.control), []);
  for (const change of [
    ({ args }) => { args.push('--strict-mcp-config'); },
    ({ args }) => { args.splice(args.indexOf('--await-initialize'), 1); },
    ({ args }) => { args.push('--plugin-dir-no-mcp=/private-other'); },
    ({ args }) => { args.push('--setting-sources='); },
    ({ args }) => { args[args.indexOf('--setting-sources=project,user,local')] = '--setting-sources=user,project,local'; },
    ({ args }) => { args[args.indexOf('--settings') + 1] = args.at(-1)!.replace('private-plans', 'private-other'); },
    ({ args }) => { args[args.indexOf('--mcp-config') + 1] = args[args.indexOf('--mcp-config') + 1]!.replace('{', '{"mcpServers":{},'); },
    ({ args }) => { args.push('--mcp-config', '{}'); },
  ] satisfies ((request: ClaudeCodeSpawnOptions) => void)[]) {
    const { control, launches, open } = await fixture(t);
    await assert.rejects(open({
      query: sdk.query,
      startup(request) {
        const options = request!.options!;
        return sdk.startup({ options: { ...options, spawnClaudeCodeProcess(actual) {
          change(actual);
          return options.spawnClaudeCodeProcess!(actual);
        } } });
      },
    }), (error: unknown) => error instanceof ControlError && error.reason.code === 'mismatch' && !error.message.includes('private'));
    assert.deepEqual(await launches(), []);
    assert.deepEqual(control.observer.receipt().observations, []);
  }
});

test('replacing a plugin or enabling its implicit MCP discovery is refused before the peer can read initialize', async t => {
  for (const patch of [{ path: '/private-other' }, { skipMcpDiscovery: false }]) {
    const { control, traffic, open } = await fixture(t);
    await assert.rejects(open({
      query: sdk.query,
      startup(request) {
        const options = request!.options!;
        return sdk.startup({ options: { ...options, plugins: options.plugins!.map(plugin => ({ ...plugin, ...patch })) } });
      },
    }), (error: unknown) => error instanceof ControlError && error.reason.field === 'plugins' && !error.message.includes('private'));
    assert.deepEqual((await traffic()).filter(frame => frame.in), []);
    assert.deepEqual(replay(control), argvFacts);
  }
});

test('every plugin launch needs its own positive acknowledgement and cannot claim settings or MCP over initialize', async t => {
  for (const [ack, code, reports] of [
    [{}, 'incomplete', []],
    [{ plugins_applied: false }, 'mismatch', [['pluginsApplied', 'initialize', false]]],
    [{ plugins_applied: 'private' }, 'invalid', []],
  ] as const) {
    const { traffic, open, control } = await fixture(t, ack);
    await assert.rejects(open(), (error: unknown) => error instanceof ControlError
      && error.reason.field === 'pluginsApplied' && error.reason.code === code);
    assert.deepEqual(replay(control), [...argvFacts, pluginFact, ...reports]);
    const records = await traffic();
    assert.equal(controlsIn(records, 'initialize').length, 1);
    assert.deepEqual(userFramesIn(records), []);
    assert.equal(alive(records[0]!.pid), false);
  }
  for (const key of ['settings_applied', 'mcp_servers_applied']) {
    const { open, control } = await fixture(t, { plugins_applied: true, [key]: true });
    await assert.rejects(open(), (error: unknown) => error instanceof ControlError && error.reason.code === 'mismatch');
    assert.deepEqual(replay(control), [...argvFacts, pluginFact, ['pluginsApplied', 'initialize', true]]);
  }
  assert.throws(() => verifyClaudeCodeDelivery(undefined, { plugins_applied: true }), ControlError);
});

const expected = { subtype: 'initialize', plugins: [{ type: 'local', path: '/private-plugin', skipMcpDiscovery: true }] };
const first = JSON.stringify({ request_id: 'first', type: 'control_request', request: expected }) + '\n';

function relay(native: Writable, check = () => {}) {
  const child = { stdin: native };
  const errors: ControlError[] = [];
  let sent = 0;
  inspectClaudeCodeInitializeWrite(child, expected, check, () => { sent++; }, error => { errors.push(error); });
  return { stdin: child.stdin, errors, sent: () => sent };
}

test('only one initialize frame reaches the native stream, even for an immediate repeated write', async () => {
  for (const duplicate of [first, first.replace('first', 'again'), first + first]) {
    const received: string[] = [];
    const native = new Writable({ write(chunk, _encoding, done) { received.push(chunk.toString()); done(); } });
    const wire = relay(native);
    const result = finished(wire.stdin);
    wire.stdin.write(first);
    wire.stdin.end(duplicate);
    await assert.rejects(result, ControlError);
    assert.equal(wire.sent(), 1);
    assert.deepEqual(received, [first]);
    assert.equal(native.destroyed, true);
  }
});

test('native write failures and withdrawal before initialize close the pipe and never publish delivery', async () => {
  for (const mode of ['throw', 'callback', 'withdraw']) {
    const native = new Writable({ write(_bytes, _encoding, done) {
      if (mode === 'throw') throw new Error('private failure');
      if (mode === 'withdraw') assert.fail('wrote after withdrawal');
      done(new Error('private failure'));
    } });
    const wire = relay(native, () => { if (mode === 'withdraw') throw new ControlError('stale', 'open'); });
    const result = finished(wire.stdin);
    wire.stdin.end(first);
    await assert.rejects(result, (error: unknown) =>
      error instanceof ControlError && !error.message.includes('private') && error.reason.code === (mode === 'withdraw' ? 'stale' : 'incomplete'));
    assert.equal(wire.sent(), 0);
    assert.equal(native.destroyed, true);
    assert.equal(wire.errors.length, 1);
  }
});

test('ordinary shutdown finishes the native pipe after exactly one delivery', async () => {
  const received: string[] = [];
  const native = new Writable({ write(chunk, _encoding, done) { received.push(chunk.toString()); done(); } });
  const wire = relay(native);
  wire.stdin.end(first);
  await finished(wire.stdin);
  assert.equal(native.writableFinished, true);
  assert.equal(wire.sent(), 1);
  assert.deepEqual(received, [first]);
  assert.deepEqual(wire.errors, []);
});

test('the installed SDK sends approved MCP over initialize and the receipt separates application from connection', async t => {
  const { control, launches, traffic, open, sources } = await fixture(t, undefined, { ...choice, mcpServersDelivery: 'initialize' });
  const connection = await open();
  try {
    const [launch] = await launches();
    assert.equal(launch!.argv.includes('--mcp-config'), false);
    const [request] = controlsIn(await traffic(), 'initialize');
    assert.deepEqual(request!.mcpServers, sources.mcpServers);
    assert.deepEqual(replay(control).slice(-2), [['pluginsApplied', 'initialize', true], ['mcpServersApplied', 'initialize', true]]);
    assert.ok(!control.observer.receipt().observations.some(row => 'field' in row && row.field === 'mcpStatus'));
  } finally { await connection.close(); }
});

test('initialize settings carry only approved native settings and hooks, with no argv fallback', async t => {
  const { control, options, sources, open, traffic } = await fixture(t,
    { plugins_applied: true, settings_applied: true }, { ...choice, settingsDelivery: 'initialize' });
  const flags = new Set<string>();
  const request = inspectClaudeCodeSources(options, control, flags);
  assert.ok(flags.has('--await-initialize') && flags.has('--initialize-fields=settings'));
  assert.ok(![...flags].some(flag => flag.startsWith('--settings ')));
  assert.deepEqual(request?.settings, {
    ...sources.settings, autoMemoryDirectory: sources.autoMemoryDirectory, plansDirectory: 'private-plans/review here',
    autoMemoryEnabled: true, autoCompactEnabled: true, fastMode: false,
  });
  assert.throws(() => inspectClaudeCodeSources({ ...options, settings: {} }, control, new Set()), ControlError);
  const alternate = { ...options, settingsDelivery: 'argv' as const };
  assert.throws(() => inspectClaudeCodeSources(alternate, control, new Set()), ControlError);
  const connection = await open();
  try {
    assert.deepEqual(controlsIn(await traffic(), 'initialize'), [request]);
    assert.deepEqual(replay(control).at(-1), ['settingsApplied', 'initialize', true]);
  } finally { await connection.close(); }

  // A peer that silently switches back to argv must fail before it can spawn.
  const changed = await fixture(t, undefined, { ...choice, settingsDelivery: 'initialize' });
  await assert.rejects(changed.open({
    query: sdk.query,
    startup(input) {
      const options = { ...input!.options!, settingsDelivery: 'argv' as const };
      return sdk.startup({ options });
    },
  }), (error: unknown) => error instanceof ControlError && error.reason.code === 'mismatch');
  assert.deepEqual(replay(changed.control), []);
});
