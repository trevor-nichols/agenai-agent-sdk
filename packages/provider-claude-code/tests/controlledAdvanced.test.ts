// ------------------------------------------------------------------------------------------------
//                controlledAdvanced.test.ts - Claude controls through the installed SDK and an inert peer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { appendFile, writeFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { ControlError, createControlReceipt } from '@agen-ai/provider-kit';

import { claudeCodeControlSchema, parseClaudeCodeControlReceipt } from '../src/controlReceipt.js';
import type {
  ClaudeCodeControlField, ClaudeCodeControlModel, ClaudeCodeControlObserver, ClaudeCodeControlReceipt, ClaudeCodeControlSelection,
  ClaudeCodeControlSourcePolicy,
} from '../src/controlTypes.js';
import { readClaudeCodeControlMenu } from '../src/node/controls/catalog.js';
import type { ClaudeCodeControlledProviderOptions } from '../src/node/controls/index.js';
import { prepareClaudeCodeControls } from '../src/node/controls/prepare.js';
import { fixture, keyAccount, loginAccount, model, sessionId, sourcePolicy } from './support/controlledSources.js';
import { turns } from './support/planPeer.js';
import { controlsIn, INITIALIZE, readTraffic, userFramesIn } from './support/realPeer.js';
import { reply } from './support/reportPeer.js';

const windowChoice = { compaction: 'auto', autoCompactWindow: 100_000 } as const;
const percentChoice = { compaction: 'auto', autoCompactPercent: 65 } as const;
const automatic = { autoCompactEnabled: true };
const appliedWindow = { ...automatic, autoCompactWindow: windowChoice.autoCompactWindow };
const context = { isAutoCompactEnabled: true, autoCompactThreshold: 83_456 };
const windowContext = { ...context, autocompactSource: 'settings', maxTokens: windowChoice.autoCompactWindow };
const variable = 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE';
type Choice = Partial<ClaudeCodeControlSelection>;

function prepare(choice: Choice, requireBeforeInput: ClaudeCodeControlField[] = [], policy: ClaudeCodeControlSourcePolicy = sourcePolicy) {
  const menu = readClaudeCodeControlMenu([model], ['manual', 'plan', 'bypassPermissions'], policy,
    { permissionPrompts: true, restricted: true, structuredOutput: false });
  return prepareClaudeCodeControls({ menu, selection: { model: model.value, ...policy, ...choice }, sessionId, requireBeforeInput });
}

test('tuning accepts only one integer in native units with explicit automatic compaction', () => {
  for (const autoCompactPercent of [1, 100]) {
    assert.equal(prepare({ ...percentChoice, autoCompactPercent }).fields.autoCompactPercent, autoCompactPercent);
  }
  for (const invalid of [
    ...[0, -1, 101, 1.5, NaN].map(autoCompactPercent => ({ ...percentChoice, autoCompactPercent })),
    ...[99_999, 100_000.1, Number.MAX_SAFE_INTEGER + 1].map(autoCompactWindow => ({ ...windowChoice, autoCompactWindow })),
    { ...windowChoice, ...percentChoice }, { autoCompactPercent: 50 }, { autoCompactWindow: 150_000 },
    { ...windowChoice, compaction: 'manual' }, { ...percentChoice, compaction: 'disabled' },
  ] as const) assert.throws(() => prepare(invalid), ControlError, JSON.stringify(invalid));
});

test('token window readback requires an explicit selection and delivery alone cannot prove an effect', () => {
  assert.doesNotThrow(() => prepare(windowChoice, ['autoCompactWindow']));
  for (const [choice, field] of [
    [{ permissionPrompts: 'host' }, 'permissionPrompts'], [{ restricted: true }, 'restricted'],
    [{}, 'autoCompactWindow'], [percentChoice, 'autoCompactPercent'],
  ] as const) {
    assert.throws(() => prepare(choice, [field]), (error: unknown) => error instanceof ControlError
      && error.reason.code === 'unsupported' && error.reason.field === field);
  }
});

for (const [field, choice] of [['permissionPrompts', { permissionPrompts: 'none' }], ['restricted', { restricted: true }]] as const) {
  test(`discovery without the exact ${field} flag in help prevents a second launch`, async t => {
    const help = '  --permission-mode <mode>  (choices: "manual", "plan")\n  --restricted-other\n  --permission-prompts-disabled';
    const f = await fixture(t, { login: field === 'restricted', help });
    const discovery = await f.discover();
    assert.equal(discovery.kind, 'available');
    assert.equal(discovery.menu.launchOptions?.[field], false);
    const prepared = f.prepare(discovery, choice);
    assert.equal(prepared.kind, 'rejected');
    assert.deepEqual([prepared.reason.code, prepared.reason.field], ['unsupported', field]);
    await f.dispose();
    assert.equal((await readTraffic(f.executable.log)).length, 1);
    assert.deepEqual(userFramesIn(await readTraffic(f.executable.traffic)), []);
  });
}

test('Plan review and explicit interactive tools require a prompt surface', () => {
  assert.equal(prepare({ permissionMode: 'plan', permissionPrompts: 'host' }).interactionMode, 'plan');
  for (const conflict of [
    { permissionMode: 'plan' }, { tools: ['EnterPlanMode'] }, { tools: ['ExitPlanMode'] }, { allowedTools: ['AskUserQuestion'] },
  ]) assert.throws(() => prepare({ ...conflict, permissionPrompts: 'none' }), (error: unknown) =>
    error instanceof ControlError && error.reason.code === 'denied' && error.reason.field === 'permissionPrompts');
});

test('restricted refuses tool restoration, bypass and nonempty sources even when the menu approves them separately', () => {
  for (const conflict of [
    { permissionMode: 'bypassPermissions' }, { tools: 'preset' }, { tools: ['Bash'] }, { allowedTools: ['WebFetch'] },
  ] as const) assert.throws(() => prepare({ ...conflict, restricted: true }), (error: unknown) =>
    error instanceof ControlError && error.reason.code === 'denied' && error.reason.field === 'restricted');
  for (const conflict of [
    { settingSources: ['project'] }, { mcpServers: 'registered' }, { plugins: 'registered' },
    { inlineSettings: 'registered' }, { autoMemoryDirectory: 'registered' }, { plansDirectory: 'registered' },
  ] as const) {
    const policy = { ...sourcePolicy, ...conflict };
    assert.doesNotThrow(() => prepare({}, [], policy));
    assert.throws(() => prepare({ restricted: true }, [], policy), (error: unknown) =>
      error instanceof ControlError && error.reason.code === 'denied' && error.reason.field === 'restricted');
  }
});

function report(effective: object, settings = effective) {
  return { applied: { effort: 'high' }, sources: [{ source: 'flagSettings', settings }], effective };
}

type Launch = { argv: string[]; envNames: string[] };

// Discovery always runs empty. Only the new session sees these scripted startup and pre-send reports.
async function trial(t: TestContext, login: boolean, selection: Choice, reports: readonly object[],
  usage: object = selection.autoCompactWindow ? windowContext : context, mode: string | null = 'default',
  models: readonly ClaudeCodeControlModel[] = [model]) {
  let approval: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const f = await fixture(t, { login, overrides: { models }, options: { readApproval: () => approval } });
  // The executable normally records environment names only. Verify the selected percentage in the
  // receiving process without recording environment values or changing the provider's process host.
  if (selection.autoCompactPercent !== undefined) {
    await appendFile(f.executable.path, `
if (process.argv.includes('--model=${model.value}')) {
  require('node:assert/strict').equal(process.env.${variable}, '${selection.autoCompactPercent}');
}
`);
  }
  const discovery = await f.discover();
  assert.equal(discovery.kind, 'available', JSON.stringify(discovery));
  const { reservationId } = discovery.menu;
  const prepared = f.prepare(discovery, selection);
  assert.equal(prepared.kind, 'ready', JSON.stringify(prepared));
  const { launch } = prepared;
  approval = launch.approval;
  assert.equal(launch.proposal.runtime.route, login ? 'harness-login' : 'api-key');
  const responses = {
    initialize: [reply('initialize', { ...INITIALIZE.response.response, account: login ? loginAccount : keyAccount, models,
      current_permission_mode: mode ?? undefined })],
    // The peer rewrites recorded request IDs everywhere, including the source literal "settings".
    get_settings: reports.map(row => reply('recorded-settings-id', row)), get_context_usage: [reply('recorded-context-id', usage)],
  };
  await writeFile(f.executable.environment.SCRIPTED_CLAUDE_BEHAVIOR!, JSON.stringify({ peer: { steps: turns(1), responses } }));
  const bindings: unknown[] = [];
  const open = async () => f.instance.adapter.createSession({
    sessionId, workingDirectory: f.workingDirectory, configuration: launch.sessionConfiguration,
    onBindingCreated(binding) { bindings.push(binding); },
  });
  const send = (session: Awaited<ReturnType<typeof open>>) => Array.fromAsync(session.startTurn({
    interactionMode: launch.interactionMode, turnId: parseAgentTurnId('controlled-advanced'), parts: [{ type: 'text', text: 'Review.' }],
  }).outputs);
  async function finish() {
    await f.dispose();
    const receipt = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(launch.receipt())));
    assert.equal(receipt.cleanup, 'confirmed');
    const launches = await readTraffic<Launch>(f.executable.log);
    assert.equal(launches.length, 2);
    assert.ok(launches.every(entry => entry.envNames.includes('ANTHROPIC_API_KEY') === !login));
    assert.equal(launches[0]!.envNames.includes(variable), false);
    assert.equal(launches[0]!.argv.some(arg => /^--(?:settings|restricted|permission-prompts)/u.test(arg)), false);
    return { receipt, probeArgv: launches[0]!.argv, ...launches[1]!, traffic: await readTraffic(f.executable.traffic) };
  }
  return { bindings, open, send, finish, reservationId, launch };
}

function sent(receipt: ClaudeCodeControlReceipt, field: ClaudeCodeControlField, destination: string, value: unknown) {
  assert.equal(receipt.fields.find(row => row.field === field)?.outcome, field === 'autoCompactWindow' ? 'matched' : 'unavailable');
  assert.deepEqual(receipt.observations.filter(fact => fact.kind === 'sent' && fact.field === field), [
    { kind: 'sent', timing: 'before_input', field, destination: 'queryOptions.' + destination, value },
  ]);
}

async function completed(f: Awaited<ReturnType<typeof trial>>) {
  const session = await f.open();
  assert.equal(f.bindings.length, 1);
  await f.send(session);
  await session.close({ reason: 'shutdown' });
  const proof = await f.finish();
  assert.equal(userFramesIn(proof.traffic).length, 1);
  assert.deepEqual([proof.receipt.send, proof.receipt.terminal, proof.receipt.invalidation], ['settled', 'completed', undefined]);
  return proof;
}

for (const login of [true, false]) {
  const route = login ? 'harness-login' : 'api-key';
  test(`${route} reserves a fresh Claude UUID before approval and claims it only after native observation`, async t => {
    const f = await trial(t, login, {}, [report({})]);
    const { reservationId } = f;
    assert.ok(reservationId);
    assert.match(reservationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    assert.deepEqual(f.launch.receipt().ids, {});
    const session = await f.open();
    assert.deepEqual(f.launch.receipt().ids, {});
    await f.send(session);
    await session.close({ reason: 'shutdown' });
    const { receipt, argv, probeArgv, traffic } = await f.finish();
    assert.equal(probeArgv.some(arg => arg.includes(reservationId)), false);
    assert.deepEqual(argv.filter(arg => arg.startsWith('--session-id')), [`--session-id=${reservationId}`]);
    const frames = userFramesIn(traffic);
    assert.equal(frames.length, 1);
    assert.equal(JSON.parse(frames[0]!.in!).session_id, reservationId);
    assert.equal(receipt.ids.sessionId, reservationId);
    assert.equal(receipt.terminal, 'completed');
  });

  test(`${route} rejects reservation overrides and SDK session ID collisions before launch`, async t => {
    const previous = await fixture(t, { login });
    const prior = await previous.discover();
    assert.equal(prior.kind, 'available');
    assert.ok(prior.menu.reservationId);
    await previous.dispose();
    const f = await fixture(t, { login });
    const discovery = await f.discover();
    assert.equal(discovery.kind, 'available');
    const { reservationId } = discovery.menu;
    assert.ok(reservationId);
    assert.notEqual(reservationId, prior.menu.reservationId);
    assert.equal(Reflect.set(discovery.menu, 'reservationId', prior.menu.reservationId), false);
    const selection = { ...sourcePolicy, model: model.value };
    for (const input of [
      { sessionId: parseAgentSessionId(reservationId), selection },
      { sessionId, selection: { ...selection, reservationId: prior.menu.reservationId } },
    ]) {
      const result = f.controlled.prepare({ discovery, ...input, expiresAtMs: Date.now() + 60_000 });
      assert.equal(result.kind, 'rejected');
      assert.deepEqual([result.reason.phase, result.reason.code], ['prepare', 'invalid']);
      assert.deepEqual(result.receipt.ids, {});
    }
    await f.dispose();
    assert.equal((await readTraffic(f.executable.log)).length, 1);
    assert.deepEqual(userFramesIn(await readTraffic(f.executable.traffic)), []);
  });

  for (const [choice, expected, field, destination] of [
    [windowChoice, appliedWindow, 'autoCompactWindow', 'settings.autoCompactWindow'],
    [percentChoice, automatic, 'autoCompactPercent', 'env.' + variable],
  ] as const) {
    test(`${route} delivers ${field} alone and records the independent context threshold before input`, async t => {
      const { receipt, argv, envNames, traffic } = await completed(await trial(t, login, choice, [report(expected)]));
      assert.deepEqual(argv.filter(arg => arg.startsWith('--settings') || arg.startsWith('--autocompact')), ['--settings']);
      assert.equal(argv[argv.indexOf('--settings') + 1], JSON.stringify(expected));
      assert.deepEqual(envNames.filter(name => name.includes('COMPACT')), field === 'autoCompactPercent' ? [variable] : []);
      const [frame] = userFramesIn(traffic);
      const prompt = traffic.findIndex(entry => entry === frame);
      assert.deepEqual(controlsIn(traffic.slice(0, prompt), 'get_context_usage'),
        [{ subtype: 'get_context_usage', detail: 'summary' }]);
      sent(receipt, field, destination, field === 'autoCompactWindow' ? windowChoice.autoCompactWindow : percentChoice.autoCompactPercent);
      const readings = receipt.observations.flatMap(fact => fact.kind === 'reported' && fact.source === 'context'
        && fact.timing === 'before_input' ? [[fact.field, fact.value]] : []);
      assert.deepEqual(Object.fromEntries(readings), {
        autoCompactEnabled: true, autoCompactThreshold: context.autoCompactThreshold,
        ...(field === 'autoCompactWindow' && { autoCompactWindow: windowChoice.autoCompactWindow }),
      });
    });
  }

  for (const permissionPrompts of ['none', 'host'] as const) {
    test(`${route} sends permissionPrompts=${permissionPrompts} with stdio and the independently approved permission mode`, async t => {
      const { receipt, argv } = await completed(await trial(t, login, { permissionPrompts, permissionMode: 'default' }, [report({})]));
      assert.deepEqual(argv.filter(flag => flag.startsWith('--permission-')), [
        '--permission-prompt-tool=stdio', '--permission-prompts=' + permissionPrompts, '--permission-mode=default',
      ]);
      sent(receipt, 'permissionPrompts', 'permissionPrompts', permissionPrompts);
    });
  }

  test(`${route} sends only the restricted flag with empty layers and strict empty MCP`, async t => {
    const { receipt, argv } = await completed(await trial(t, login, { restricted: true }, [report({})]));
    assert.deepEqual(argv.filter(flag => /^--(?:restricted|tools|allowedTools|setting|strict|mcp|plugin|permission|allow-dangerously)/u.test(flag)).sort(),
      ['--permission-prompt-tool=stdio', '--restricted', '--setting-sources=', '--strict-mcp-config']);
    sent(receipt, 'restricted', 'extraArgs.restricted', true);
  });

  for (const [field, choice, mode] of [
    ['permissionPrompts', { permissionPrompts: 'none' }, 'plan'], ['permissionPrompts', { permissionPrompts: 'none' }, null],
    ['restricted', { restricted: true }, 'bypassPermissions'], ['restricted', { restricted: true }, null],
  ] as const) {
    test(`${route} refuses ${mode ?? 'missing mode'} for ${field} even with no selected mode`, async t => {
      const f = await trial(t, login, choice, [report({})], context, mode);
      await assert.rejects(f.open);
      assert.deepEqual(f.bindings, []);
      const { receipt, traffic } = await f.finish();
      assert.deepEqual(userFramesIn(traffic), []);
      assert.deepEqual(receipt.ids, {});
      assert.deepEqual([receipt.send, receipt.refusal?.phase, receipt.refusal?.code, receipt.refusal?.field],
        ['refused', 'open', mode === null ? 'incomplete' : 'mismatch', 'permissionMode']);
    });
  }
}

const fastModel = { ...model, supportsFastMode: true };
for (const field of ['autoMemoryEnabled', 'fastMode'] as const) {
  for (const phase of ['open', 'send'] as const) {
    test(`a contradictory ${field} setting at ${phase} prevents the first Claude prompt`, async t => {
      const opening = phase === 'open';
      const choice = { [field]: opening };
      const changed = { [field]: !opening };
      const reports = opening ? [report(changed, choice)] : [report(choice), report(choice, changed)];
      const f = await trial(t, opening, choice, reports, context, 'default', [fastModel]);
      if (opening) {
        await assert.rejects(f.open);
        assert.deepEqual(f.bindings, []);
      } else {
        const session = await f.open();
        await assert.rejects(f.send(session), ControlError);
        await session.close({ reason: 'shutdown' });
      }
      const { receipt, traffic } = await f.finish();
      assert.deepEqual(userFramesIn(traffic), []);
      assert.deepEqual([receipt.send, receipt.refusal?.phase, receipt.refusal?.code, receipt.refusal?.field],
        ['refused', phase, 'mismatch', field]);
    });
  }
}

test('sparse settings preserve memory and Fast choices without confirming either effect', async t => {
  const choice = { fastMode: false, autoMemoryEnabled: true };
  const { receipt } = await completed(await trial(t, true, choice, [report({}), report(choice)], context, 'default', [fastModel]));
  for (const field of ['fastMode', 'autoMemoryEnabled']) {
    assert.equal(receipt.fields.find(entry => entry.field === field)?.outcome, 'unavailable');
  }
});

test('a different concrete context model prevents binding without publishing the private report', async t => {
  for (const selected of [model, { ...model, value: 'sonnet', resolvedModel: model.value }]) {
    const f = await trial(t, selected === model, { model: selected.value }, [report({})],
      { ...context, model: 'claude-private-alternative[1m]' }, 'default', [selected]);
    await assert.rejects(f.open);
    assert.deepEqual(f.bindings, []);
    const { receipt, traffic } = await f.finish();
    assert.deepEqual(userFramesIn(traffic), []);
    assert.deepEqual([receipt.send, receipt.refusal?.phase, receipt.refusal?.code, receipt.refusal?.field],
      ['refused', 'open', 'mismatch', 'model']);
    assert.doesNotMatch(JSON.stringify(receipt), /private-alternative/u);
  }
});

test('context suffixes and aliases cannot confirm the primary model before a Claude reply', async t => {
  const alias = { ...model, value: 'sonnet', resolvedModel: model.value };
  for (const [selected, actual] of [
    [alias, 'sonnet'], [alias, model.value + '[1M]'], [{ ...alias, value: model.value + '[1m]' }, model.value],
    [{ ...model, value: 'preview' }, model.value],
  ] as const) {
    const f = await trial(t, false, { model: selected.value }, [report({})], { ...context, model: actual }, 'default', [selected]);
    const { receipt } = await completed(f);
    assert.equal(receipt.fields.find(entry => entry.field === 'model')?.outcome, 'unavailable');
  }
});

const modelOverride = { modelSettings: { [model.value]: { autoCompactWindow: 'auto' } } };
for (const [name, login, choice, settings, usage, field] of [
  ['missing enabled state', true, percentChoice, report(automatic), { autoCompactThreshold: 50_000 }, 'autoCompactEnabled'],
  ['disabled state', false, windowChoice, report(appliedWindow), { ...windowContext, isAutoCompactEnabled: false }, 'compaction'],
  ['missing threshold', true, percentChoice, report(automatic), { isAutoCompactEnabled: true }, 'autoCompactThreshold'],
  ['zero threshold', false, windowChoice, report(appliedWindow), { ...windowContext, autoCompactThreshold: 0 }, 'autoCompactThreshold'],
  ['non-integer threshold', false, percentChoice, report(automatic), { ...context, autoCompactThreshold: 0.5 }, 'autoCompactThreshold'],
  ['threshold beyond window', true, windowChoice, report(appliedWindow), { ...windowContext, autoCompactThreshold: 100_001 }, 'autoCompactThreshold'],
  ['missing window source', true, windowChoice, report(appliedWindow), { ...context, maxTokens: 100_000 }, 'autoCompactWindow'],
  ['missing window size', false, windowChoice, report(appliedWindow), { ...context, autocompactSource: 'settings' }, 'autoCompactWindow'],
  ['overridden source', false, windowChoice, report(appliedWindow), { ...windowContext, autocompactSource: 'env' }, 'autoCompactWindow'],
  ['model cap', true, { ...windowChoice, autoCompactWindow: 300_000 }, report({ ...automatic, autoCompactWindow: 300_000 }),
    { ...windowContext, maxTokens: 200_000 }, 'autoCompactWindow'],
  ['missing effective window', false, windowChoice, report(automatic, appliedWindow), windowContext, 'autoCompactWindow'],
  ['missing effective settings', true, percentChoice, { sources: [] }, context, 'autoCompactPercent'],
  ['contradictory auto mode', false, percentChoice, report({ autoCompactEnabled: false }, automatic), context, 'compaction'],
  ['changed effective window', true, windowChoice, report({ ...automatic, autoCompactWindow: 150_000 }, appliedWindow), windowContext, 'autoCompactWindow'],
  ['changed flag window', true, windowChoice, report(appliedWindow, { ...automatic, autoCompactWindow: 125_000 }), windowContext, 'autoCompactWindow'],
  ['model override', false, windowChoice, report({ ...appliedWindow, ...modelOverride }, appliedWindow), windowContext, 'autoCompactWindow'],
  ['window and percentage', true, percentChoice, report(appliedWindow, automatic), context, 'autoCompactPercent'],
  ['conflicting environment', false, percentChoice, report({ ...automatic, env: { [variable]: '30' } }, automatic), context, 'autoCompactPercent'],
] as const) {
  test(`${login ? 'harness-login' : 'api-key'} refuses ${name} before binding or sending a prompt`, async t => {
    const f = await trial(t, login, choice, [settings], usage);
    await assert.rejects(f.open);
    assert.deepEqual(f.bindings, []);
    const { receipt, traffic } = await f.finish();
    assert.deepEqual(userFramesIn(traffic), []);
    assert.deepEqual(receipt.ids, {});
    assert.deepEqual([receipt.send, receipt.refusal?.phase, receipt.refusal?.field], ['refused', 'open', field]);
    if (name === 'missing threshold') assert.equal(receipt.refusal?.code, 'incomplete');
    if (name === 'model cap') {
      assert.ok(receipt.observations.some(row => row.kind === 'reported' && row.field === 'autoCompactWindow' && row.value === 200_000));
      assert.equal(receipt.fields.find(row => row.field === 'autoCompactWindow')?.outcome, 'mismatch');
    }
  });
}

for (const [login, choice, expected, change] of [
  [true, windowChoice, appliedWindow, { autoCompactWindow: 200_000 }],
  [false, percentChoice, automatic, modelOverride],
] as const) {
  test(`${login ? 'harness-login' : 'api-key'} rechecks effective window settings immediately before dispatch`, async t => {
    const f = await trial(t, login, choice, [report(expected), report({ ...expected, ...change }, expected)]);
    const session = await f.open();
    await assert.rejects(f.send(session), ControlError);
    await session.close({ reason: 'shutdown' });
    const { receipt, traffic } = await f.finish();
    assert.deepEqual(userFramesIn(traffic), []);
    assert.deepEqual([receipt.send, receipt.refusal?.phase], ['refused', 'send']);
  });
}

// Build a structurally valid dispatch independently of Claude's chronology checks, then replay it.
function replayDispatch(choice: Choice, startup: (observer: ClaudeCodeControlObserver) => void) {
  const { provider, schemaRevision, fields } = claudeCodeControlSchema;
  const selection: ClaudeCodeControlSelection = { ...sourcePolicy, model: model.value, ...choice };
  const observer = createControlReceipt({ provider, schemaRevision, fields }, {
    selection, runtime: { route: 'api-key', version: 'fixture' }, proposalRevision: 'approved', launchId: 'receipt',
  });
  for (const field of Object.keys(selection) as (keyof typeof selection)[]) {
    observer.sent(field, fields[field].destinations[0]!, selection[field]);
  }
  startup(observer);
  observer.dispatch();
  observer.bind({ requestId: 'ac917451-d521-46ce-a638-fa45b31421fd' });
  return () => parseClaudeCodeControlReceipt(observer.receipt());
}

test('portable replay refuses absent or contradictory inherited modes for restricted and no-prompt launches', () => {
  for (const [choice, conflict] of [[{ permissionPrompts: 'none' }, 'plan'], [{ restricted: true }, 'bypassPermissions']] as const) {
    assert.throws(replayDispatch(choice, () => {}), TypeError);
    assert.throws(replayDispatch(choice, observer => observer.reported('permissionMode', 'initialize', conflict)), TypeError);
    assert.doesNotThrow(replayDispatch(choice, observer => observer.reported('permissionMode', 'initialize', 'default')));
  }
});

test('portable replay refuses dispatch without independent positive startup evidence for tuning', () => {
  for (const [choice, enabled, threshold, window, valid] of [
    [percentChoice, undefined, 100, undefined, false], [percentChoice, false, 100, undefined, false],
    [percentChoice, true, undefined, undefined, false], [percentChoice, true, 0, undefined, false],
    [percentChoice, true, 100, undefined, true], [windowChoice, true, 100, undefined, false],
    [windowChoice, true, 100_001, 100_000, false], [windowChoice, true, 83_456, 100_000, true],
  ] as const) {
    const replay = replayDispatch(choice, observer => {
      if (enabled !== undefined) observer.reported('autoCompactEnabled', 'context', enabled);
      if (threshold !== undefined) observer.reported('autoCompactThreshold', 'context', threshold);
      if (window !== undefined) observer.reported('autoCompactWindow', 'context', window);
    });
    if (valid) assert.doesNotThrow(replay);
    else assert.throws(replay, TypeError);
  }
});
