// ------------------------------------------------------------------------------------------------
//                controlledSandbox.test.ts - Require command sandbox startup and a fresh operational report
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import { ControlError } from '@agen-ai/provider-kit';

import { parseClaudeCodeControlReceipt } from '../src/controlReceipt.js';
import type { ClaudeCodeControlledProviderOptions } from '../src/node/controls/index.js';
import { fixture, keyAccount, loginAccount, model, sessionId } from './support/controlledSources.js';
import { turns } from './support/planPeer.js';
import { controlsIn, INITIALIZE, readTraffic, userFramesIn } from './support/realPeer.js';
import { reply } from './support/reportPeer.js';

const sandbox = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false } as const;
const flags = { source: 'flagSettings', settings: { sandbox } };
const settings = { effective: { sandbox }, sources: [flags] };
const ready = {
  supported: true, enabled: true, enabled_in_settings: true, locked: true, overrides_locked: true, mode: 'regular',
  unsandboxed_fallback: false, excluded_commands: [], dependencies: { errors: [], warnings: [] },
};

async function trial(t: TestContext, login: boolean, change: {
  initialize?: object; dialogs?: readonly object[]; reports?: readonly object[];
} = {}) {
  let approval: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const f = await fixture(t, { login, options: { readApproval: () => approval } });
  const discovery = await f.discover();
  assert.equal(discovery.kind, 'available');
  const prepared = f.prepare(discovery, { sandbox }, ['sandboxReady']);
  assert.equal(prepared.kind, 'ready', JSON.stringify(prepared));
  const { launch } = prepared;
  approval = launch.approval;
  const responses = {
    initialize: [reply('init-id', {
      ...INITIALIZE.response.response, account: login ? loginAccount : keyAccount, models: [model],
      current_permission_mode: 'default', ...change.initialize,
    })],
    get_settings: (change.reports ?? [settings]).map(row => reply('settings-id', row)),
    get_sandbox_dialog: (change.dialogs ?? [ready]).map(row => reply('dialog-id', row)),
  };
  await writeFile(f.executable.environment.SCRIPTED_CLAUDE_BEHAVIOR!, JSON.stringify({ peer: { steps: turns(1), responses } }));
  const bindings: unknown[] = [];
  const open = async () => f.instance.adapter.createSession({
    sessionId, workingDirectory: f.workingDirectory, configuration: launch.sessionConfiguration,
    onBindingCreated(binding) { bindings.push(binding); },
  });
  const send = (session: Awaited<ReturnType<typeof open>>) => Array.fromAsync(session.startTurn({
    interactionMode: launch.interactionMode, turnId: parseAgentTurnId('sandbox-command'), parts: [{ type: 'text', text: 'Review.' }],
  }).outputs);
  async function finish() {
    await f.dispose();
    const receipt = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(launch.receipt())));
    assert.equal(receipt.cleanup, 'confirmed');
    const launches = await readTraffic<{ argv: string[] }>(f.executable.log);
    assert.equal(launches.length, 2);
    assert.ok(!launches[0]!.argv.includes('--settings'));
    const args = launches[1]!.argv;
    assert.equal(args.filter(arg => arg === '--settings').length, 1);
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]!), { sandbox });
    const traffic = await readTraffic(f.executable.traffic);
    return { receipt, prompts: userFramesIn(traffic), dialogs: controlsIn(traffic, 'get_sandbox_dialog') };
  }
  return { open, send, finish, bindings };
}

for (const login of [true, false]) {
  test(`a required command sandbox needs two native reads (${login ? 'login' : 'key'})`, async t => {
    // An older CLI omitted the optional initialize bit but returned the same native dialog.
    const f = await trial(t, login, login ? { initialize: { sandbox_enabled: true } } : {});
    const session = await f.open();
    await f.send(session);
    await session.close({ reason: 'shutdown' });
    const { receipt, dialogs, prompts } = await f.finish();
    assert.equal(receipt.send, 'settled');
    assert.equal(dialogs.length, 2);
    assert.equal(prompts.length, 1);
    assert.deepEqual(receipt.observations.flatMap(o => o.kind === 'reported' && o.field === 'sandboxEnabled' ? [o.value] : []),
      login ? [true] : []);
    assert.ok(receipt.observations.some(o => o.kind === 'reported' && o.field === 'sandboxReady' && o.value === true));
  });
}

for (const [name, change] of [
  ['negative initialization', { initialize: { sandbox_enabled: false } }],
  ['inherited bypass', { initialize: { current_permission_mode: 'bypassPermissions' } }],
  ['missing mode', { initialize: { current_permission_mode: undefined } }],
  ['no operational status', { dialogs: [{}] }],
  ['initialization warning', { dialogs: [{ ...ready, dependencies: { errors: [], warnings: ['unavailable'] } }] }],
  ['disabled by policy', { reports: [{ ...settings, effective: { sandbox: { ...sandbox, enabled: false } } }] }],
  ['missing sandbox argument report', { reports: [{ ...settings, sources: [] }] }],
] as const) {
  test(`command sandbox admission rejects ${name}`, async t => {
    const f = await trial(t, true, change);
    await assert.rejects(f.open, ControlError);
    const { receipt, prompts } = await f.finish();
    assert.deepEqual(f.bindings, []);
    assert.equal(receipt.send, 'refused');
    assert.deepEqual(prompts, []);
  });
}

for (const [name, change] of [
  ['exempt commands', { excluded_commands: ['private-command'] }], ['fallback', { unsandboxed_fallback: true }],
  ['unlocked', { overrides_locked: false }], ['unsupported', { supported: false }],
] as const) {
  test(`a command sandbox with ${name} at the second read stops input`, async t => {
    const f = await trial(t, false, { dialogs: [ready, { ...ready, ...change }] });
    const session = await f.open();
    await assert.rejects(f.send(session), ControlError);
    await session.close({ reason: 'shutdown' });
    const { receipt, prompts } = await f.finish();
    assert.deepEqual(receipt.observations.flatMap(o => o.kind === 'reported' && o.field === 'sandboxReady' ? [o.value] : []), [true, false]);
    assert.equal(receipt.send, 'refused');
    assert.deepEqual(prompts, []);
    assert.equal(JSON.stringify(receipt).includes('private-command'), false);
  });
}
