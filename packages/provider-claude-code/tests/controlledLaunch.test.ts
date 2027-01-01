// ------------------------------------------------------------------------------------------------
//                controlledLaunch.test.ts - Installed SDK command delivery and controlled prompt admission
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';

import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ControlError, controlReason, createControlReceipt } from '@agen-ai/provider-kit';
import * as sdk from '@anthropic-ai/claude-agent-sdk';

import { claudeCodeControlSchema, parseClaudeCodeControlReceipt } from '../src/controlReceipt.js';
import { claudeCodeControlFields, type ClaudeCodeControlSelection } from '../src/controlTypes.js';
import { applyClaudeCodeControls, verifyClaudeCodeDelivery } from '../src/node/controls/options.js';
import type { ClaudeCodeControlRuntime } from '../src/node/controls/runtime.js';
import { createClaudeCodeQueryOptions } from '../src/node/queryOptions.js';
import type { ClaudeAgentSdkModule, ClaudeCodeSpawnOptions } from '../src/node/sdk/contracts.js';
import { openClaudeCodeConnection } from '../src/node/session/native.js';
import { fixture as sessionFixture } from './support/controlledEvidence.js';
import { readPeerLaunch, readPeerPid, writeClaudeCodePeer } from './support/peer.js';

async function expectInheritedPrompt(f: ReturnType<typeof sessionFixture>, ...frames: Record<string, unknown>[]) {
  const drain = await f.start(() => f.feed(...frames));
  assert.equal(f.writes.length, 1);
  f.feed({ type: 'result', subtype: 'success', is_error: false, result: 'ok', user_message_uuid: f.writes[0]!.uuid });
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  const receipt = f.read();
  assert.equal(receipt.invalidation, undefined);
  assert.ok(!receipt.fields.some(field => field.field === 'permissionMode' && 'selected' in field));
  assert.ok(!receipt.observations.some(fact => fact.kind === 'sent' && fact.field === 'permissionMode'));
}

test('a fully omitted inherited mode leaves the prompt available without inventing a default', async t => {
  const f = sessionFixture(t, { inheritedMode: 'unreported' });
  await expectInheritedPrompt(f, { type: 'system', subtype: 'init' }, { type: 'system', subtype: 'status', status: null });
  assert.deepEqual(f.values('permissionMode'), []);
  assert.deepEqual(f.values('currentMode'), []);
});

const idle = { type: 'system', subtype: 'status', status: null };
const retry = { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 2, retry_delay_ms: 50,
  error_status: 529, error: 'overloaded' };
const goal = { condition: 'private reason', set_at: 100, tokens_at_start: 0 };
const activity = {
  requesting: { ...idle, status: 'requesting' },
  compacting: { ...idle, status: 'compacting' },
  'successful compaction': { ...idle, compact_result: 'success' },
  'failed compaction': { ...idle, compact_result: 'failed' },
  'compaction error': { ...idle, compact_error: 'private reason' },
  'model API retry': retry,
  'post-turn summary': { type: 'system', subtype: 'post_turn_summary', summarizes_uuid: randomUUID(),
    status_category: 'done', status_detail: 'private reason', needs_action: 'none' },
  'mid-turn progress': { type: 'system', subtype: 'task_summary', detail: 'private reason' },
  'goal iteration': { type: 'active_goal', value: { ...goal, iterations: 1 } },
};

for (const [name, frame] of Object.entries(activity)) {
  test(`a prior primary ${name} report blocks the prompt even after an idle update`, async t => {
    const f = sessionFixture(t);
    const drain = await f.start(() => f.feed(frame, idle));
    assert.deepEqual(f.writes, []);
    assert.equal(await drain(), 'failed');
    const receipt = f.read();
    assert.deepEqual(receipt.invalidation, controlReason('mismatch', 'observe'));
    assert.deepEqual(receipt.refusal, controlReason('mismatch', 'send'));
    assert.deepEqual(receipt.ids, {});
    assert.doesNotMatch(JSON.stringify(receipt), /private reason/u);
    assert.deepEqual(await f.runtime.close(), { cleanup: 'completed' });
  });
}

test('independent work, mode-only updates and idle status leave the primary prompt available', async t => {
  const f = sessionFixture(t, { inheritedMode: 'unreported' });
  await expectInheritedPrompt(f, idle, { ...idle, permissionMode: 'default' },
    { type: 'active_goal', value: null }, { type: 'active_goal', value: { ...goal, iterations: 0 } },
    { type: 'system', subtype: 'task_summary', detail: null }, { type: 'system', subtype: 'task_summary', detail: '' },
    ...Object.values(activity).map(frame => ({ ...frame, agent_id: 'child' })),
    ...Object.values(activity).map(frame => ({ ...frame, origin: { kind: 'task-notification' } })),
    { ...retry, subtype: 'control_request_progress', request_id: randomUUID(), status: 'api_retry' },
    ...['running', 'requires_action', 'idle'].map(state => ({ type: 'system', subtype: 'session_state_changed', state })));
});

test('request, retry, compaction and progress reports after dispatch preserve the approved turn', async t => {
  const f = sessionFixture(t);
  const drain = await f.start();
  f.feed(activity.requesting, retry, activity.compacting, activity['failed compaction'],
    activity['mid-turn progress'], activity['goal iteration'], activity['post-turn summary'],
    { type: 'result', subtype: 'success', is_error: false, result: 'ok', user_message_uuid: f.writes[0]!.uuid });
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  assert.equal(f.read().invalidation, undefined);
  assert.deepEqual(f.values('terminalSubtype'), ['success']);
});

for (const subtype of ['init', 'status']) {
  test(`a first system/${subtype} reports the inherited mode without a permission setting`, async t => {
    const frame = { type: 'system', subtype, permissionMode: 'default' };
    await expectInheritedPrompt(sessionFixture(t, { inheritedMode: 'unreported' }), frame);
    const other = { ...frame, permissionMode: 'acceptEdits' };
    await expectInheritedPrompt(sessionFixture(t, { inheritedMode: 'unreported' }),
      { ...frame, agent_id: 'child' }, other, { ...frame, origin: { kind: 'task-notification' } }, other);
    await expectInheritedPrompt(sessionFixture(t, { inheritedMode: 'acceptEdits' }), other);
  });

  test(`invalid or conflicting inherited system/${subtype} modes prevent dispatch even after restoration`, async t => {
    const baseline = { type: 'system', subtype: subtype === 'init' ? 'status' : 'init', permissionMode: 'default' };
    const conflict = { type: 'system', subtype, permissionMode: 'acceptEdits' };
    for (const { inheritedMode, frames } of [
      { inheritedMode: 'unreported', frames: [baseline, conflict, baseline] },
      { inheritedMode: 'default', frames: [conflict, baseline] },
      { inheritedMode: 'unreported', frames: [{ ...conflict, permissionMode: 'unknown' }] },
      { inheritedMode: 'unreported', frames: [{ ...conflict, permissionMode: null }] },
    ] as const) {
      const f = sessionFixture(t, { inheritedMode });
      const drain = await f.start(() => f.feed(...frames));
      assert.deepEqual(f.writes, []);
      assert.equal(await drain(), 'failed');
      assert.deepEqual(f.read().invalidation, controlReason('mismatch', 'observe', 'permissionMode'));
      assert.deepEqual(f.read().refusal, controlReason('mismatch', 'send'));
    }
  });
}

const callback = () => ({ requestId: randomUUID(), signal: AbortSignal.timeout(3_000) });

function askRead(f: ReturnType<typeof sessionFixture>, agentID?: string) {
  return f.runtime.prompts.canUseTool('Read', { file_path: 'sample' }, {
    toolUseID: 'read', ...callback(), ...(agentID && { agentID }),
  });
}

async function immediate<T>(reply: Promise<T>) {
  await flush();
  assert.notEqual(await Promise.race([reply, Promise.resolve('pending')]), 'pending', 'callback left waiting for a turn');
  return reply;
}

for (const phase of ['before start', 'during start', 'at reservation']) {
  test(`a primary tool callback ${phase} cannot be approved by the first Task`, { timeout: 5_000 }, async t => {
    let prior: ReturnType<typeof askRead> | undefined;
    const f = sessionFixture(t, { onReserve() { if (phase === 'at reservation') ask(); } });
    function ask() { prior = askRead(f); }
    if (phase === 'before start') {
      prior = askRead(f);
      assert.equal((await immediate(prior))?.behavior, 'deny');
      assert.equal(f.read().invalidation?.code, 'mismatch');
    }
    const drain = await f.start(phase === 'during start' ? ask : undefined);
    assert.ok(prior);
    assert.deepEqual(f.writes, []);
    assert.equal((await prior)?.behavior, 'deny');
    assert.equal(await drain(), 'failed');
    const receipt = f.read();
    assert.equal(receipt.send, 'refused');
    assert.equal(receipt.refusal?.code, 'mismatch');
    assert.equal(receipt.invalidation?.code, 'mismatch');
    assert.deepEqual(receipt.ids, {});
    assert.deepEqual(await f.runtime.close(), { cleanup: 'completed' });
  });
}

test('a refusal fallback callback before dispatch stays unanswered and disqualifies the session', async t => {
  const f = sessionFixture(t);
  const dialog = f.runtime.prompts.onUserDialog;
  assert.ok(dialog);
  assert.equal(await immediate(dialog({ dialogKind: 'refusal_fallback_prompt', payload: {} }, callback())), null);
  assert.equal(f.read().invalidation?.code, 'mismatch');
  const drain = await f.start();
  assert.deepEqual(f.writes, []);
  assert.equal(await drain(), 'failed');
  assert.equal(f.read().send, 'refused');
  assert.deepEqual(await f.runtime.close(), { cleanup: 'completed' });
});

test('early child, elicitation and notice callbacks end without entering or invalidating the new turn', async t => {
  const f = sessionFixture(t);
  const { onUserDialog, onElicitation } = f.runtime.prompts;
  assert.ok(onUserDialog);
  assert.equal((await immediate(askRead(f, 'child')))?.behavior, 'deny');
  assert.deepEqual(await immediate(onElicitation({ serverName: 'test', message: 'Continue?' }, callback())), { action: 'decline' });
  assert.equal(await immediate(onUserDialog({ dialogKind: 'auto_mode_server_fallback', payload: {} }, callback())), null);
  assert.equal(f.read().invalidation, undefined);
  const drain = await f.start();
  assert.equal(f.writes.length, 1);
  f.feed({ type: 'result', subtype: 'success', is_error: false, result: 'ok', user_message_uuid: f.writes[0]!.uuid });
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  assert.equal(f.read().invalidation, undefined);
  assert.deepEqual(await f.runtime.close(), { cleanup: 'completed' });
});

for (const agent of ['primary', 'child']) {
  test(`a ${agent} tool callback after dispatch still reaches its approver once`, { timeout: 5_000 }, async t => {
    const f = sessionFixture(t);
    const drain = await f.start();
    let approvals = 0;
    const outcome = drain(request => {
      assert.equal(request.requestKind, 'approval');
      const option = request.options.find(choice => choice.optionId === 'allow-once');
      assert.ok(option);
      approvals++;
      return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
    });
    const reply = await askRead(f, agent === 'child' ? 'child' : undefined);
    assert.equal(reply?.behavior, 'allow');
    assert.equal(approvals, 1);
    f.feed({ type: 'result', subtype: 'success', is_error: false, result: 'ok', user_message_uuid: f.writes[0]!.uuid });
    assert.equal(await outcome, 'completed');
    f.observer.settle('completed');
    assert.equal(f.read().invalidation, undefined);
    assert.deepEqual(await f.runtime.close(), { cleanup: 'completed' });
  });
}

const minimum = { model: 'claude-sonnet-4-6', settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const;
const selection = {
  ...minimum, permissionMode: 'default', tools: [], disallowedTools: ['WebSearch', 'WebFetch', 'Agent(fork)', 'mcp__*'],
  persistSession: false, autoMemoryEnabled: false, compaction: 'manual', fastMode: false, effort: 'high',
  thinking: { type: 'adaptive', display: 'omitted' }, executionLimits: { maxTurns: 5, maxBudgetUsd: 2.5, taskBudget: { total: 500 } },
} as const;

async function fixture(t: TestContext, choice: ClaudeCodeControlSelection = selection) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'controlled-launch-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const peer = await writeClaudeCodePeer(cwd, { frames: [
    { direction: 'stdin', frame: { request_id: 'init' } },
    { direction: 'stdout', frame: { type: 'control_response', response: {
      request_id: 'init', subtype: 'success', response: { current_permission_mode: 'default', models: [] },
    } } },
  ] });
  const observer = createControlReceipt(claudeCodeControlSchema, {
    runtime: { version: 'test', route: 'harness-login' }, launchId: randomUUID(), proposalRevision: 'test', selection: choice,
  });
  const control: ClaudeCodeControlRuntime = {
    selection: choice, sessionId: parseAgentSessionId('controlled-launch'), observer,
    workingDirectory: cwd, nativeSessionId: randomUUID(), executableVersion: 'test', expiresAtMs: Date.now() + 10_000,
    menu: { version: 1, fields: claudeCodeControlFields, permissionModes: [], exclusions: [], models: [] },
    check: () => undefined, guard: check => check(), checkAccount: () => undefined, reserveSend: () => assert.fail(),
  };
  const base = createClaudeCodeQueryOptions({
    cwd, opening: { kind: 'create', sessionId: control.nativeSessionId }, pathToClaudeCodeExecutable: peer.path,
    env: { HOME: cwd, CLAUDE_CONFIG_DIR: join(cwd, '.claude'), PATH: process.env.PATH!, ...peer.environment },
    abortController: new AbortController(), stderr: () => undefined,
    prompts: { canUseTool: async () => assert.fail(), onElicitation: async () => assert.fail() },
  });
  const options = applyClaudeCodeControls(base, control);
  return { control, options, base, cwd };
}

test('the SDK delivers exactly the approved options before the first input, independently of its initialize reply', async t => {
  const { control, options, cwd, base } = await fixture(t);
  const connection = await openClaudeCodeConnection({ sdk, control, options, signal: AbortSignal.timeout(5_000) });
  t.after(() => connection.close().then(() => undefined));
  const { argv, env } = await readPeerLaunch(cwd);
  assert.deepEqual(argv, [
    '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
    '--thinking=adaptive', '--thinking-display=omitted', '--effort=high', '--max-turns=5', '--max-budget-usd=2.5',
    '--task-budget=500', '--model=claude-sonnet-4-6', '--permission-prompt-tool=stdio',
    '--disallowedTools=WebSearch,WebFetch,Agent(fork),mcp__*', '--tools=', '--setting-sources=', '--strict-mcp-config',
    '--permission-mode=default', '--include-hook-events', '--include-partial-messages', `--session-id=${control.nativeSessionId}`,
    '--no-session-persistence', '--settings', '{"autoMemoryEnabled":false,"autoCompactEnabled":false,"fastMode":false}',
  ]);
  assert.equal(Object.fromEntries(env).DISABLE_AUTO_COMPACT, '1');
  assert.equal(Object.fromEntries(env).DISABLE_COMPACT, undefined);
  assert.equal(base.env?.DISABLE_AUTO_COMPACT, undefined);
  assert.deepEqual(base.tools, { type: 'preset', preset: 'claude_code' });
  assert.deepEqual(options.mcpServers, {});
  const receipt = parseClaudeCodeControlReceipt(control.observer.receipt());
  assert.deepEqual(receipt.ids, {});
  assert.equal(receipt.send, 'prepared');
  assert.deepEqual(Object.fromEntries(receipt.observations.filter(fact => fact.kind === 'sent')
    .map(fact => [fact.destination, fact.value])), Object.fromEntries(Object.entries(selection)
    .map(([key, value]) => [`queryOptions.${key}`, value])));
  assert.equal(await connection.close(), true);
});

test('omission, preset and lists, explicit bypass and compaction remain distinct on the SDK wire', async t => {
  for (const choice of [
    minimum,
    { ...minimum, tools: 'preset', compaction: 'auto', persistSession: true, thinking: { type: 'disabled' } },
    { ...minimum, tools: ['Read', 'Grep'], permissionMode: 'bypassPermissions', compaction: 'disabled',
      thinking: { type: 'enabled', budgetTokens: 2048 } },
  ] satisfies ClaudeCodeControlSelection[]) {
    const { control, options, cwd } = await fixture(t, choice);
    const connection = await openClaudeCodeConnection({ sdk, control, options, signal: AbortSignal.timeout(5_000) });
    try {
      const { argv, env } = await readPeerLaunch(cwd);
      const { tools, compaction } = control.selection;
      assert.deepEqual(argv.filter(flag => flag.startsWith('--tools=')),
        tools === undefined ? [] : [tools === 'preset' ? '--tools=default' : '--tools=Read,Grep']);
      assert.equal(argv.includes('--allow-dangerously-skip-permissions'), control.selection.permissionMode === 'bypassPermissions');
      assert.equal(argv.includes('--no-session-persistence'), false);
      assert.equal(Object.fromEntries(env).DISABLE_COMPACT, compaction === 'disabled' ? '1' : undefined);
      assert.equal(Object.fromEntries(env).DISABLE_AUTO_COMPACT, undefined);
      assert.equal(argv.includes('--settings'), compaction !== undefined);
      if (compaction) assert.deepEqual(JSON.parse(argv[argv.indexOf('--settings') + 1]!), { autoCompactEnabled: compaction === 'auto' });
    } finally {
      assert.equal(await connection.close(), true);
    }
  }
});

function altered(change: (request: ClaudeCodeSpawnOptions) => void): ClaudeAgentSdkModule {
  return {
    query: sdk.query,
    startup: request => {
      const options = request!.options!;
      return sdk.startup({ options: { ...options, spawnClaudeCodeProcess(actual) {
        change(actual);
        return options.spawnClaudeCodeProcess!(actual);
      } } });
    },
  };
}

test('rejected SDK launches never start a process, expose raw values or publish sent evidence', async t => {
  const changes: ((request: ClaudeCodeSpawnOptions) => void)[] = [
    request => { request.command += '-other'; },
    request => { request.cwd = tmpdir(); },
    request => { request.args.push('--resume=another'); },
    request => { request.args.push('--tools='); },
    request => { request.args.push('--await-initialize', '--initialize-fields=settings'); },
    request => { request.args.push('--mcp-config', 'private-value'); },
    request => { request.args.push('--plugin-dir', 'private-value'); },
    request => { request.args[request.args.indexOf('--tools=')] = '--tools=default'; },
    request => { request.args[request.args.findIndex(arg => arg.startsWith('--session-id='))] = '--session-id=' + randomUUID(); },
    request => { request.args.splice(request.args.indexOf('--strict-mcp-config'), 1); },
    request => { request.args.splice(request.args.indexOf('--permission-prompt-tool=stdio'), 1); },
    request => { request.args.splice(request.args.indexOf('--setting-sources='), 1); },
    request => { request.args.pop(); },
    request => { request.args[request.args.length - 1] = '{"autoMemoryEnabled":true,"autoMemoryEnabled":false,"autoCompactEnabled":false,"fastMode":false}'; },
    request => { delete request.env.DISABLE_AUTO_COMPACT; },
    request => { request.env.ANTHROPIC_API_KEY = 'private-value'; },
    request => { request.env.HOME = 'private-value'; },
  ];
  for (const change of changes) {
    const { control, options, cwd } = await fixture(t);
    await assert.rejects(openClaudeCodeConnection({ sdk: altered(change), control, options }),
      (error: unknown) => error instanceof ControlError && error.reason.code === 'mismatch' && !error.message.includes('private-value'));
    assert.equal(await readPeerPid(cwd, 'pid'), undefined);
    assert.deepEqual(control.observer.receipt().observations, []);
  }
});

test('controlled startup requires both native callbacks while ordinary reads remain callback-free', async t => {
  const { control, options, base, cwd } = await fixture(t);
  for (const missing of ['canUseTool', 'onElicitation'] as const) {
    const incomplete = { ...options };
    delete incomplete[missing];
    await assert.rejects(openClaudeCodeConnection({ sdk, control, options: incomplete }),
      { reason: { code: 'incomplete', phase: 'open', action: 'stop' } });
    assert.equal(await readPeerPid(cwd, 'pid'), undefined);
    assert.deepEqual(control.observer.receipt().observations, []);
  }
  delete base.canUseTool;
  delete base.onElicitation;
  const ordinary = await openClaudeCodeConnection({ sdk, options: base, signal: AbortSignal.timeout(5_000) });
  try {
    assert.equal((await readPeerLaunch(cwd)).argv.includes('--permission-prompt-tool=stdio'), false);
  } finally {
    assert.equal(await ordinary.close(), true);
  }
});

test('a peer that skips spawn cannot provide a verified session, and withdrawal precedes spawning', async t => {
  const { control, options, cwd } = await fixture(t);
  const unlaunched = { query: () => ({ initializationResult: async () => ({}), close() {} }) } as unknown as ClaudeAgentSdkModule;
  await assert.rejects(openClaudeCodeConnection({ sdk: unlaunched, control, options }), { reason: { code: 'incomplete', phase: 'open', action: 'stop' } });
  const revoked = await fixture(t);
  await assert.rejects(openClaudeCodeConnection({
    sdk, options: revoked.options, control: { ...revoked.control, check: () => { throw new ControlError('stale', 'open'); } },
  }), { reason: { code: 'stale', phase: 'open', action: 'rediscover' } });
  assert.equal(await readPeerPid(cwd, 'pid'), undefined);
  assert.equal(await readPeerPid(revoked.cwd, 'pid'), undefined);
});

test('a second launch is refused even after initialization and invalidates the first before input', async t => {
  const { control, options, cwd } = await fixture(t);
  let repeat: (() => void) | undefined;
  let recheck: (() => void) | undefined;
  const wrapper: ClaudeAgentSdkModule = {
    query: sdk.query,
    startup: request => {
      const approved = request!.options!;
      return sdk.startup({ options: { ...approved, spawnClaudeCodeProcess(actual) {
        repeat = () => approved.spawnClaudeCodeProcess!(actual);
        return approved.spawnClaudeCodeProcess!(actual);
      } } });
    },
  };
  const connection = await openClaudeCodeConnection({
    sdk: wrapper, control: { ...control, guard: check => { recheck = check; } }, options, signal: AbortSignal.timeout(5_000),
  });
  try {
    const pid = await readPeerPid(cwd, 'pid');
    assert.ok(pid && repeat && recheck);
    assert.throws(repeat, ControlError);
    assert.throws(recheck, ControlError);
    assert.equal(await readPeerPid(cwd, 'pid'), pid);
  } finally {
    assert.equal(await connection.close(), true);
  }
});

test('a second writer or transport cannot add an option, switch delivery or claim unexpected initialization', async t => {
  const { base, control, options } = await fixture(t);
  for (const extra of [{ resume: randomUUID() }, { extraArgs: {} }, { settings: {} }, { plugins: [] }, { env: { DISABLE_COMPACT: '1' } }]) {
    assert.throws(() => applyClaudeCodeControls({ ...base, ...extra }, control), ControlError);
  }
  for (const delivery of ['settingsDelivery', 'mcpServersDelivery', 'pluginDelivery']) {
    await assert.rejects(openClaudeCodeConnection({ sdk, control, options: { ...options, [delivery]: 'initialize' } }), ControlError);
  }
  verifyClaudeCodeDelivery(control, {});
  for (const ack of ['settings_applied', 'mcp_servers_applied', 'plugins_applied']) {
    verifyClaudeCodeDelivery(control, { [ack]: false });
    assert.throws(() => verifyClaudeCodeDelivery(control, { [ack]: true }), ControlError);
    assert.throws(() => verifyClaudeCodeDelivery(control, { [ack]: 1 }), ControlError);
  }
});
