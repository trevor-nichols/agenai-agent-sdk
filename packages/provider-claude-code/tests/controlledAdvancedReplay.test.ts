// ------------------------------------------------------------------------------------------------
//                controlledAdvancedReplay.test.ts - Claude launch combinations and startup evidence
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { controlReason, createControlReceipt } from '@agen-ai/provider-kit';

import { claudeCodeControlSchema, parseClaudeCodeControlReceipt } from '../src/controlReceipt.js';
import type { ClaudeCodeControlField, ClaudeCodeControlObserver, ClaudeCodeControlSandbox } from '../src/controlTypes.js';

const base = { model: 'sonnet', settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const;
const sandbox = {
  enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
} as const satisfies ClaudeCodeControlSandbox;
const requestId = 'ac917451-d521-46ce-a638-fa45b31421fd';
const sessionId = 'a1d227be-5a30-42e3-a5f4-f947c3d42ff7';
const { provider, fields, schemaRevision } = claudeCodeControlSchema;
// Build otherwise consistent counterexamples with the shared engine, omitting the provider-specific gate.
const generic = { provider, fields, schemaRevision };
type Selection = Partial<Record<ClaudeCodeControlField, unknown>>;
const destinations: Partial<Record<ClaudeCodeControlField, string>> = {
  autoCompactWindow: 'queryOptions.settings.autoCompactWindow',
  autoCompactPercent: 'queryOptions.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
  restricted: 'queryOptions.extraArgs.restricted',
};

function proposal(extra: Selection, schema = claudeCodeControlSchema, requireBeforeInput: ClaudeCodeControlField[] = []) {
  return createControlReceipt(schema, {
    launchId: 'launch', proposalRevision: 'revision', runtime: { version: 'fixture', route: 'harness-login' },
    selection: { ...base, ...extra }, requireBeforeInput,
  });
}

function sent(extra: Selection, schema = claudeCodeControlSchema) {
  const observer = proposal(extra, schema);
  for (const row of observer.receipt().fields) {
    if ('selected' in row) observer.sent(row.field, destinations[row.field] ?? 'queryOptions.' + row.field, row.selected);
  }
  return observer;
}

function dispatched(observer: ClaudeCodeControlObserver) {
  observer.dispatch();
  observer.bind({ requestId });
  observer.bind({ sessionId });
  observer.reported('terminalSubtype', 'result', 'success');
  observer.settle('completed');
  observer.cleanup('confirmed');
  return observer.receipt();
}

function replay(observer: ClaudeCodeControlObserver) {
  const wire = dispatched(observer);
  const parsed = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(wire)));
  assert.deepEqual(parsed, wire);
  return parsed;
}

function rejectCombination(extra: Selection) {
  assert.throws(() => proposal(extra), TypeError);
  assert.throws(() => parseClaudeCodeControlReceipt(proposal(extra, generic).receipt()), TypeError);
}

test('automatic compaction keeps the requested window or percentage separate from the native threshold', () => {
  for (const [field, value] of [
    ['autoCompactWindow', 100_000], ['autoCompactWindow', Number.MAX_SAFE_INTEGER],
    ['autoCompactPercent', 1], ['autoCompactPercent', 100],
  ] as const) {
    const observer = sent({ compaction: 'auto', [field]: value });
    observer.reported('autoCompactEnabled', 'context', true);
    observer.reported('autoCompactThreshold', 'context', value === 100_000 ? 100_000 : 75_000);
    if (field === 'autoCompactWindow') observer.reported(field, 'context', value);
    const wire = replay(observer);
    assert.equal(wire.schemaRevision, 3);
    assert.equal(wire.fields.length, 40);
    assert.throws(() => parseClaudeCodeControlReceipt({ ...wire, schemaRevision: 2 }), TypeError);
    assert.equal(wire.fields.find(row => row.field === field)?.outcome, field === 'autoCompactWindow' ? 'matched' : 'unavailable');
    const observations = wire.observations.map(event => event.kind === 'sent' && event.field === field
      ? { ...event, destination: 'queryOptions.' + field } : event);
    assert.throws(() => parseClaudeCodeControlReceipt({ ...wire, observations }), TypeError);
    const { schemaRevision: _revision, ...untagged } = wire;
    assert.throws(() => parseClaudeCodeControlReceipt(untagged), TypeError);
  }
});

test('tuning requires exactly one valid native unit and automatic compaction', () => {
  for (const [key, value] of [['autoCompactWindow', 100_000], ['autoCompactPercent', 80]] as const) {
    rejectCombination({ [key]: value });
    for (const compaction of ['manual', 'disabled']) rejectCombination({ [key]: value, compaction });
    for (const invalid of [0, -1, value + 0.5, String(value), false, Number.MAX_SAFE_INTEGER + 1,
      key === 'autoCompactWindow' ? 99_999 : 101]) {
      assert.throws(() => proposal({ compaction: 'auto', [key]: invalid }), TypeError);
    }
  }
  rejectCombination({ compaction: 'auto', autoCompactWindow: 100_000, autoCompactPercent: 80 });
  assert.throws(() => proposal({}, claudeCodeControlSchema, ['autoCompactWindow']), TypeError);
  assert.throws(() => sent({}).reported('autoCompactWindow', 'context', 100_000), TypeError);
  replay(sent({ compaction: 'auto' }));
});

test('tuned dispatch requires enabled compaction, a positive threshold and exact window readback when requested', () => {
  for (const window of [false, true]) {
    const tuning = window ? { autoCompactWindow: 100_000 } : { autoCompactPercent: 65 };
    for (const issue of ['enabled', 'disabled', 'threshold', 'zero', ...(window ? ['window', 'excess'] : [])]) {
      const startup = (schema: typeof claudeCodeControlSchema) => {
        const observer = sent({ compaction: 'auto', ...tuning }, schema);
        if (issue !== 'enabled') observer.reported('autoCompactEnabled', 'context', issue !== 'disabled');
        const threshold = issue === 'zero' ? 0 : issue === 'excess' ? 100_001 : 60_000;
        if (issue !== 'threshold') observer.reported('autoCompactThreshold', 'context', threshold);
        if (window && issue !== 'window') observer.reported('autoCompactWindow', 'context', 100_000);
        return observer;
      };
      const forged = dispatched(startup(generic));
      assert.throws(() => parseClaudeCodeControlReceipt(forged), TypeError);
      const refused = startup(claudeCodeControlSchema);
      refused.refuse(controlReason('incomplete', 'open', 'autoCompactThreshold'));
      refused.cleanup('confirmed');
      assert.equal(parseClaudeCodeControlReceipt(refused.receipt()).send, 'refused');
    }
  }
  const capped = sent({ compaction: 'auto', autoCompactWindow: 100_000 });
  capped.reported('autoCompactEnabled', 'context', true);
  capped.reported('autoCompactThreshold', 'context', 70_000);
  capped.reported('autoCompactWindow', 'context', 80_000);
  assert.throws(() => capped.dispatch());
  capped.refuse(controlReason('mismatch', 'open', 'autoCompactWindow'));
  capped.cleanup('confirmed');
  const refused = parseClaudeCodeControlReceipt(capped.receipt());
  assert.equal(refused.send, 'refused');
  assert.equal(refused.fields.find(row => row.field === 'autoCompactWindow')?.outcome, 'mismatch');
});

test('prompt routing remains independent of permission mode and cannot restore removed interaction tools', () => {
  for (const permissionPrompts of ['none', 'host']) {
    const observer = sent({ permissionPrompts, permissionMode: 'dontAsk', tools: 'preset' });
    observer.reported('permissionMode', 'initialize', 'dontAsk');
    const wire = replay(observer);
    assert.equal(wire.fields.find(row => row.field === 'permissionPrompts')?.outcome, 'unavailable');
  }
  rejectCombination({ permissionPrompts: 'none', permissionMode: 'plan' });
  for (const tool of ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion']) {
    for (const key of ['tools', 'allowedTools']) rejectCombination({ permissionPrompts: 'none', [key]: [tool] });
  }
  for (const permissionPrompts of ['dontAsk', 'default', true]) assert.throws(() => proposal({ permissionPrompts }), TypeError);
});

test('restricted mode preserves omission and excludes source expansion, bypass and tool restoration', () => {
  const observer = sent({ restricted: true, tools: [], allowedTools: [], permissionPrompts: 'host' });
  observer.reported('permissionMode', 'initialize', 'default');
  const wire = replay(observer);
  assert.deepEqual(wire.observations.filter(fact => fact.kind === 'sent' && fact.field === 'restricted'), [
    { kind: 'sent', timing: 'before_input', field: 'restricted', destination: 'queryOptions.extraArgs.restricted', value: true },
  ]);
  assert.equal(replay(sent({})).fields.find(row => row.field === 'restricted')?.reason, 'inherited');
  for (const restricted of [false, null, 'true']) assert.throws(() => proposal({ restricted }), TypeError);
  for (const choice of [
    { settingSources: ['project'] }, { mcpServers: 'registered' }, { plugins: 'registered' }, { inlineSettings: 'registered' },
    { autoMemoryDirectory: 'registered' }, { plansDirectory: 'registered' }, { permissionMode: 'bypassPermissions' },
    { tools: 'preset' }, { tools: ['Read'] }, { allowedTools: ['Read'] },
  ]) rejectCombination({ restricted: true, ...choice });
});

const modeConflicts = [
  [{ permissionPrompts: 'none' }, 'plan'],
  [{ restricted: true }, 'bypassPermissions'],
  [{ sandbox }, 'bypassPermissions'],
] as const;

test('restricted, sandbox and silent launches require a compatible inherited permission mode', () => {
  replay(sent({ permissionPrompts: 'host' }));
  for (const [choice, mode] of modeConflicts) {
    const early = sent(choice);
    early.reported('permissionMode', 'initialize', 'default');
    assert.throws(() => early.reported('currentMode', 'system/status', mode), TypeError);
    for (const missing of [true, false]) {
      const observer = sent(choice, generic);
      if (!missing) observer.reported('permissionMode', 'initialize', mode);
      if ('sandbox' in choice) observer.reported('sandboxReady', 'getSandboxDialog', true);
      const forged = dispatched(observer);
      assert.throws(() => parseClaudeCodeControlReceipt(forged), TypeError);
    }
    const refused = sent(choice);
    refused.reported('permissionMode', 'initialize', mode);
    refused.refuse(controlReason('mismatch', 'open', 'permissionMode'));
    refused.cleanup('confirmed');
    assert.equal(parseClaudeCodeControlReceipt(refused.receipt()).send, 'refused');
  }
});

test('contradictory native permission updates require invalidation before recording the new mode', () => {
  for (const [choice, mode] of modeConflicts) {
    for (const [field, source] of [['permissionMode', 'system/init'], ['currentMode', 'system/status']] as const) {
      for (const invalidated of [true, false]) {
        const observer = sent(choice, invalidated ? claudeCodeControlSchema : generic);
        observer.reported('permissionMode', 'initialize', 'default');
        if ('sandbox' in choice) observer.reported('sandboxReady', 'getSandboxDialog', true);
        observer.dispatch();
        observer.bind({ requestId });
        observer.bind({ sessionId });
        if (invalidated) observer.invalidate(controlReason('mismatch', 'observe', 'permissionMode'));
        observer.reported(field, source, mode);
        const receipt = observer.receipt();
        if (invalidated) assert.deepEqual(parseClaudeCodeControlReceipt(receipt), receipt);
        else assert.throws(() => parseClaudeCodeControlReceipt(receipt), TypeError);
      }
    }
  }
});

test('native sandbox policy requires the complete closed shape and independent positive readiness', () => {
  for (const initialize of [true, false]) {
    const observer = sent({ sandbox });
    observer.reported('permissionMode', 'initialize', 'default');
    if (initialize) observer.reported('sandboxEnabled', 'initialize', true);
    observer.reported('sandboxReady', 'getSandboxDialog', true);
    const wire = replay(observer);
    assert.equal(wire.fields.find(row => row.field === 'sandbox')?.outcome, 'unavailable');
  }
  for (const key of Object.keys(sandbox) as (keyof ClaudeCodeControlSandbox)[]) {
    assert.throws(() => proposal({ sandbox: { ...sandbox, [key]: !sandbox[key] } }), TypeError);
    const { [key]: _omitted, ...partial } = sandbox;
    assert.throws(() => proposal({ sandbox: partial }), TypeError);
  }
  assert.throws(() => proposal({ sandbox: { ...sandbox, extra: true } }), TypeError);
  for (const choice of [{ permissionMode: 'bypassPermissions' }, { plugins: 'registered' },
    { inlineSettings: 'registered' }, { mcpServers: 'registered' }]) rejectCombination({ sandbox, ...choice });
});

test('sandbox replay rejects missing, spurious, duplicate and out-of-order startup facts', () => {
  for (const field of ['sandboxEnabled', 'sandboxReady'] as const) {
    assert.throws(() => proposal({}, claudeCodeControlSchema, [field]), TypeError);
  }
  for (const issue of ['missing', 'spurious', 'duplicate', 'late', 'disabled', 'unavailable']) {
    const observer = sent(issue === 'spurious' ? {} : { sandbox }, generic);
    observer.reported('permissionMode', 'initialize', 'default');
    if (issue === 'disabled') observer.reported('sandboxEnabled', 'initialize', false);
    if (issue !== 'missing') observer.reported('sandboxReady', 'getSandboxDialog', issue !== 'unavailable');
    if (issue === 'late') observer.reported('sandboxEnabled', 'initialize', true);
    if (issue === 'duplicate') observer.reported('sandboxReady', 'getSandboxDialog', true);
    const forged = dispatched(observer);
    assert.throws(() => parseClaudeCodeControlReceipt(forged), TypeError);
  }
});

test('sandbox refusal preserves initial denial or a single pre-input readiness withdrawal', () => {
  for (const denial of ['disabled', 'unavailable', 'withdrawn', 'conflict']) {
    const observer = sent({ sandbox });
    observer.reported('permissionMode', 'initialize', 'default');
    if (denial === 'disabled') observer.reported('sandboxEnabled', 'initialize', false);
    else {
      if (denial !== 'unavailable') observer.reported('sandboxReady', 'getSandboxDialog', true);
      if (denial === 'conflict') observer.conflict('sandboxReady', 'getSandboxDialog');
      else observer.reported('sandboxReady', 'getSandboxDialog', false);
    }
    assert.throws(() => observer.dispatch());
    observer.refuse(controlReason('denied', 'open', 'sandbox'));
    observer.cleanup('confirmed');
    const receipt = parseClaudeCodeControlReceipt(observer.receipt());
    assert.deepEqual([receipt.send, receipt.cleanup], ['refused', 'confirmed']);
  }
});
