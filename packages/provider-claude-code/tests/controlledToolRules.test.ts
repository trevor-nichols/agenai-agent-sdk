// ------------------------------------------------------------------------------------------------
//                controlledToolRules.test.ts - Native Claude rule scope, provenance and replay
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ControlError, createControlReceipt } from '@agen-ai/provider-kit';

import { claudeCodeControlSchema, parseClaudeCodeControlReceipt } from '../src/controlReceipt.js';
import type { ClaudeCodeControlField, ClaudeCodeControlSelection } from '../src/controlTypes.js';
import { readClaudeCodeControlMenu } from '../src/node/controls/catalog.js';
import { applyClaudeCodeControls } from '../src/node/controls/options.js';
import { prepareClaudeCodeControls } from '../src/node/controls/prepare.js';
import type { ClaudeCodeControlRuntime } from '../src/node/controls/runtime.js';
import { verifyClaudeCodeSettingsAtInput, verifyClaudeCodeStartup } from '../src/node/controls/startup.js';
import { readClaudeCodeInitialization } from '../src/node/session/native.js';

const sources = { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const;
const model = { value: 'sonnet', resolvedModel: 'claude-sonnet-4-6', displayName: 'Sonnet' };
const menu = readClaudeCodeControlMenu([model], ['manual', 'plan'], sources);
const base = { ...sources, model: model.value };
const choice = { ...base, allowedTools: ['Read'], disallowedTools: ['WebSearch', 'WebFetch', 'Agent(fork)', 'mcp__*'] };
const sessionId = parseAgentSessionId('controlled-rules');
const settings = { sources: [] };
const signal = new AbortController().signal;
const fields = ['allowedTools', 'disallowedTools'] as const;
const cli = { source: 'cliArg', editability: 'session' };
const grant = { ...cli, rule: 'Read', behavior: 'allow' };
const denied = choice.disallowedTools.map(rule => ({ ...cli, rule, behavior: 'deny' }));
const privateRule = { behavior: 'ask', rule: 'Read(/private/source)', source: 'policySettings', editability: 'readonly' };
const state = {
  originalCwd: '/private/workspace', managedOnly: false, workspaceDirectories: [],
  rules: [privateRule, ...denied.toReversed(), grant],
};

function prepare(selection: ClaudeCodeControlSelection, requireBeforeInput: ClaudeCodeControlField[] = [], catalog = menu) {
  return prepareClaudeCodeControls({ menu: catalog, selection, sessionId, requireBeforeInput });
}

function fixture(required: ClaudeCodeControlField[] = [...fields], route = 'harness-login', selection: ClaudeCodeControlSelection = choice) {
  const observer = createControlReceipt(claudeCodeControlSchema, {
    runtime: { version: '0.3.358', route }, launchId: randomUUID(), proposalRevision: 'tool-rules',
    selection: prepare(selection, required).fields, requireBeforeInput: required,
  });
  for (const key of Object.keys(selection) as (keyof typeof selection)[]) observer.sent(key, 'queryOptions.' + key, selection[key]);
  const control: ClaudeCodeControlRuntime = {
    sessionId, nativeSessionId: randomUUID(), workingDirectory: state.originalCwd, selection, observer,
    executableVersion: '2.1.358', menu, expiresAtMs: Date.now() + 10_000, check() {}, checkAccount() {},
    guard() {}, reserveSend() { assert.fail(); },
  };
  const initialization = readClaudeCodeInitialization({ models: [model], claude_code_version: control.executableVersion });
  return {
    control, observer,
    open: (report: unknown) => verifyClaudeCodeStartup(control,
      { initialization, query: { listPermissionRules: async () => report } }, settings, signal),
    recheck: (report: unknown) => verifyClaudeCodeSettingsAtInput(control, settings, { listPermissionRules: async () => report }, signal),
    replay: () => parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(observer.receipt()))),
  };
}

test('the frozen rule menu separates native approval grants, named inventory and scoped exclusions', () => {
  assert.ok(Object.isFrozen(menu.toolRules?.allowedTools) && Object.isFrozen(menu.toolRules?.disallowedTools));
  assert.ok(menu.toolRules?.allowedTools.includes('Read'));
  for (const name of ['Agent(fork)', 'mcp__*']) {
    assert.ok(menu.toolRules?.disallowedTools.includes(name));
    assert.ok(!menu.toolRules?.allowedTools.includes(name));
    assert.throws(() => prepare({ ...base, allowedTools: [name] }), ControlError);
    assert.throws(() => prepare({ ...base, tools: [name] }), ControlError);
  }
  for (const field of fields) {
    assert.throws(() => prepare(base, [field]), ControlError);
    assert.throws(() => prepare({ ...base, [field]: [] }, [field]), ControlError);
    assert.throws(() => prepare(choice, [], { ...menu, toolRules: { ...menu.toolRules!, [field]: [] } }), ControlError);
    for (const name of ['Read(/private)', 'WebSearch,Read', 'mcp__private__*', 'Agent(other)']) {
      assert.throws(() => prepare({ ...base, [field]: [name] }), ControlError);
    }
  }
  const { control } = fixture();
  const options = applyClaudeCodeControls({
    cwd: control.workingDirectory, pathToClaudeCodeExecutable: '/private/claude', sessionId: control.nativeSessionId,
    env: {}, tools: { type: 'preset', preset: 'claude_code' },
  }, control);
  assert.equal(Object.hasOwn(options, 'tools'), false);
  assert.deepEqual(options.allowedTools, choice.allowedTools);
  assert.deepEqual(options.disallowedTools, choice.disallowedTools);
});

for (const route of ['harness-login', 'api-key']) {
  test(route + ' confirms selected cliArg rules in approved order, with no inventory or enforcement inference', async () => {
    const f = fixture([...fields], route);
    await f.open({ state });
    await f.recheck(state);
    f.observer.dispatch();
    f.observer.bind({ requestId: randomUUID() });
    const receipt = f.replay();
    for (const field of fields) {
      assert.equal(receipt.fields.find(entry => entry.field === field)?.outcome, 'matched');
      assert.deepEqual(receipt.observations.filter(entry => entry.kind === 'reported' && entry.field === field), [
        { kind: 'reported', timing: 'before_input', field, source: 'listPermissionRules', value: choice[field] },
      ]);
    }
    assert.equal(receipt.fields.find(entry => entry.field === 'toolInventory')?.outcome, 'unavailable');
    assert.ok(!JSON.stringify(receipt).includes('private'));
  });
}

test('withheld, incomplete, managed-only or wrong-source reports never certify selected rules', async () => {
  for (const change of [
    { withheld: true }, { errors: [{}] }, { truncated: true }, { rules: [null] }, { managedOnly: true },
    { rules: [...denied, { ...grant, source: 'session' }] }, { rules: [grant] }, { rules: [] },
    { rules: [...state.rules, { ...privateRule, rule: '(withheld)' }] },
    { rules: [...state.rules, { ...privateRule, source: 'unknown' }] },
  ]) {
    const f = fixture();
    await assert.rejects(f.open({ state: { ...state, ...change } }), (error: unknown) =>
      error instanceof ControlError && error.reason.code === 'incomplete');
    assert.equal(f.replay().send, 'prepared');
  }
  const optional = fixture([]);
  await optional.open(undefined);
  for (const field of fields) assert.equal(optional.replay().fields.find(entry => entry.field === field)?.outcome, 'unavailable');
});

test('inactive, duplicate and opposite rules block dispatch even when readback was optional', async () => {
  for (const rows of [[{ ...grant, notInEffect: true }], [grant, grant], [{ ...grant, behavior: 'ask' }]]) {
    const f = fixture([]);
    await assert.rejects(f.open({ ...state, rules: [...denied, ...rows] }), ControlError);
    assert.equal(f.replay().fields.find(entry => entry.field === 'allowedTools')?.outcome, 'mismatch');
    assert.throws(() => f.observer.dispatch(), ControlError);
  }
});

test('the final native read rejects lost evidence, a changed directory and rule drift before input', async () => {
  const f = fixture();
  await f.open(state);
  for (const report of [undefined, { ...state, originalCwd: '/another' }, { ...state, withheld: true },
    { ...state, rules: denied }, { ...state, rules: [...denied, { ...grant, behavior: 'deny' }] }]) {
    await assert.rejects(f.recheck(report), (error: unknown) => error instanceof ControlError && error.reason.phase === 'send');
  }
  assert.equal(f.replay().send, 'prepared');
});

test('a command-line grant outside the approved set blocks opening and the final read on both routes', async () => {
  const extra = { ...grant, rule: 'Bash' };
  for (const route of ['harness-login', 'api-key']) {
    for (const [selection, rules] of [
      [{ ...base, allowedTools: ['Read'] }, [grant]],
      [{ ...base, disallowedTools: choice.disallowedTools }, denied],
    ] as const) {
      const unapproved = { ...state, rules: [...rules, extra] };
      const early = fixture([], route, selection);
      await assert.rejects(early.open(unapproved), (error: unknown) => error instanceof ControlError
        && error.reason.phase === 'open' && error.reason.code === 'mismatch');
      assert.throws(() => early.observer.dispatch());
      assert.doesNotMatch(JSON.stringify(early.replay()), /Bash/u);

      const late = fixture([], route, selection);
      const approved = { ...state, rules: [...rules, { ...extra, source: 'policySettings', editability: 'readonly' },
        { ...extra, source: 'userSettings', editability: 'persistent' }] };
      await late.open(approved);
      await late.recheck(approved);
      await assert.rejects(late.recheck(unapproved), (error: unknown) => error instanceof ControlError
        && error.reason.phase === 'send' && error.reason.code === 'mismatch');
      assert.equal(late.replay().send, 'prepared');
    }
  }
});

test('a conflicting command-line rule still vetoes optional readback when unrelated settings failed', async () => {
  const selection = { ...base, disallowedTools: ['WebSearch'] };
  const errors = [{ path: '/private/settings', message: 'unrelated error' }];
  const report = { ...state, errors, rules: [{ ...grant, rule: 'WebSearch' }] };
  const f = fixture([], 'harness-login', selection);
  await assert.rejects(f.open({ state: report }), (error: unknown) => error instanceof ControlError
    && error.reason.code === 'mismatch' && error.reason.field === 'disallowedTools');
  const receipt = f.replay();
  assert.equal(receipt.fields.find(row => row.field === 'disallowedTools')?.outcome, 'mismatch');
  assert.ok(!receipt.observations.some(row => row.kind === 'reported' && row.source === 'listPermissionRules'));
  assert.doesNotMatch(JSON.stringify(receipt), /private|unrelated/u);
  assert.throws(() => f.observer.dispatch());

  const late = fixture([], 'api-key', selection);
  await late.open({ ...state, rules: [denied[0]] });
  await assert.rejects(late.recheck(report), (error: unknown) => error instanceof ControlError
    && error.reason.code === 'mismatch' && error.reason.phase === 'send');
});

test('optional missing startup evidence still checks for a first contradiction before input', async () => {
  for (const selection of [{ ...base, allowedTools: ['Read'] }, { ...base, disallowedTools: ['WebSearch'] },
    { ...base, allowedTools: [] }, { ...base, disallowedTools: [] }]) {
    const f = fixture([], 'harness-login', selection);
    await f.open(undefined);
    await f.recheck(undefined);
    await assert.rejects(f.recheck({ ...state, rules: [{ ...grant, rule: 'WebSearch' }] }), (error: unknown) =>
      error instanceof ControlError && error.reason.phase === 'send' && error.reason.code === 'mismatch');
    const receipt = f.replay();
    assert.equal(receipt.send, 'prepared');
    assert.ok(!receipt.observations.some(row => row.kind === 'reported' && row.source === 'listPermissionRules'));
  }
});

test('offline replay rejects a missing or undersized rule count and unapproved report names', async () => {
  const f = fixture();
  await f.open(state);
  const receipt = f.replay();
  const changed = (field: ClaudeCodeControlField, value: unknown) => receipt.observations.map(row =>
    row.kind === 'reported' && row.field === field ? { ...row, value } : row);
  for (const observations of [
    receipt.observations.filter(row => row.kind !== 'reported' || row.field !== 'permissionRules'),
    changed('permissionRules', { count: 4 }), changed('allowedTools', ['Bash']), changed('disallowedTools', ['WebFetch']),
  ]) assert.throws(() => parseClaudeCodeControlReceipt({ ...receipt, observations }), TypeError);
});
