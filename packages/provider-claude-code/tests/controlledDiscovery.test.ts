// ------------------------------------------------------------------------------------------------
//                controlledDiscovery.test.ts - One authorized no-prompt probe via the installed SDK
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId, type AgentRequest, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import { controlReason } from '@agen-ai/provider-kit';
import * as sdk from '@anthropic-ai/claude-agent-sdk';

import { parseClaudeCodeControlReceipt } from '../src/index.js';
import type { ClaudeCodeControlledProviderOptions } from '../src/node/controls/index.js';
import { fixture, keyAccount, loginAccount, model, sessionId, sourcePolicy } from './support/controlledSources.js';
import { temporaryDirectory } from './support/harness.js';
import { result as terminal } from './support/planPeer.js';
import { INITIALIZE, PEER_SESSION, peerUuid, readTraffic, userFramesIn, type ScriptedClaudeCodePeerStep } from './support/realPeer.js';

for (const login of [false, true]) {
  const route = login ? 'harness-login' : 'api-key';
  test(`${route} has no native reads before authority, including through readiness and authentication`, async t => {
    let loaded = false;
    const f = await fixture(t, { login, options: { readAuthority: () => null, sdk: async () => {
      loaded = true;
      throw new Error('unexpected SDK load');
    } } });
    const readiness = await f.instance.checkReadiness();
    assert.equal(readiness.status, 'unavailable');
    assert.equal(readiness.reason?.code, 'claude_code_control_discovery_required');
    assert.equal(f.instance.authenticationState, undefined);
    assert.equal(f.instance.adapter.authentication.kind, 'unsupported');
    assert.equal(f.instance.accountQuota.kind, 'unsupported');
    assert.equal(f.instance.environment.kind, 'unsupported');
    assert.equal((await f.discover()).kind, 'unavailable');
    assert.equal(loaded, false);
    assert.deepEqual(await f.commands(), []);
  });

  test(`${route} discovers only in the authorized workspace and uses a separate, nonpersistent query`, async t => {
    const f = await fixture(t, { login });
    assert.deepEqual(await f.commands(), []);
    const discovery = await f.discover();
    assert.equal(discovery.kind, 'available', JSON.stringify(discovery));
    assert.deepEqual(discovery.menu.models, [model]);
    assert.ok(Object.isFrozen(discovery.menu.models[0]?.supportedEffortLevels));
    assert.deepEqual(discovery.menu.sourcePolicy, sourcePolicy);
    const calls = await f.commands();
    assert.ok(calls.every(call => call.cwd === f.workingDirectory));
    const probes = calls.filter(call => ['--version', '--help', 'auth'].includes(call.command));
    assert.deepEqual(probes.map(call => call.command).sort(), ['--help', '--version']);
    assert.ok(probes.every(call => !call.apiKey));
    const launches = await readTraffic<{ argv: string[]; envNames: string[] }>(f.executable.log);
    assert.equal(launches.length, 1);
    for (const flag of ['--setting-sources=', '--strict-mcp-config', '--no-session-persistence']) {
      assert.ok(launches[0]!.argv.includes(flag));
    }
    assert.equal(launches[0]!.envNames.includes('ANTHROPIC_API_KEY'), !login);
    const traffic = await readTraffic(f.executable.traffic);
    assert.deepEqual(userFramesIn(traffic), []);
    assert.ok(traffic.every(entry => !entry.in || ['initialize', 'get_settings', 'mcp_status'].includes(JSON.parse(entry.in).request?.subtype)));
    const result = f.prepare(discovery);
    assert.equal(result.kind, 'ready', JSON.stringify(result));
    assert.equal(result.launch.proposal.runtime.route, route);
    assert.equal(result.launch.proposal.runtime.executableVersion, INITIALIZE.response.response.claude_code_version);
    assert.ok(!JSON.stringify([discovery, result.launch.proposal]).includes(loginAccount.email));
    assert.equal((await f.discover()).kind, 'unavailable');
    assert.deepEqual(await f.commands(), calls);
  });
}

test('withdrawal while loading the SDK blocks discovery spawn', async t => {
  let authority = 'revision-one';
  const f = await fixture(t, { options: {
    readAuthority: () => authority,
    sdk: async () => {
      authority = 'revision-two';
      return { version: '0.0.1', query: () => assert.fail('must not open a query') };
    },
  } });
  const result = await f.discover();
  assert.equal(result.kind, 'unavailable');
  assert.equal(result.reason.code, 'stale');
  assert.deepEqual(await readTraffic(f.executable.log), []);
});

for (const [name, overrides, reason] of [
  ['alternate provider', { account: { ...keyAccount, apiProvider: 'bedrock' } }, 'denied'],
  ['competing token', { account: { ...keyAccount, tokenSource: 'claude.ai' } }, 'denied'],
  ['unverified key', { account: loginAccount }, 'denied'],
  ['version disagreement', { claude_code_version: '8.7.6' }, 'mismatch'],
  ['present malformed models', { models: null }, 'incomplete'],
  ['duplicate model', { models: [model, model] }, 'ambiguous'],
] as const) {
  test(`discovery refuses ${name} without silently repairing native replies`, async t => {
    const f = await fixture(t, { overrides });
    const result = await f.discover();
    assert.equal(result.kind, 'unavailable');
    assert.equal(result.reason.code, reason);
    assert.deepEqual(userFramesIn(await readTraffic(f.executable.traffic)), []);
  });
}

for (const target of ['executable', 'configDir']) {
  test(`an updated ${target} needs a new discovery before consent`, async t => {
    const f = await fixture(t);
    const discovery = await f.discover();
    assert.equal(discovery.kind, 'available');
    if (target === 'executable') await appendFile(f.executable.path, '\n');
    else {
      await rename(f.options.configDir, f.options.configDir + '-prior');
      await mkdir(f.options.configDir);
    }
    const result = f.prepare(discovery);
    assert.equal(result.kind, 'rejected');
    assert.equal(result.reason.code, 'stale');
  });
}

test('excluded project and local settings cannot influence discovery through fallback masking', async t => {
  const f = await fixture(t);
  const settings = JSON.stringify({ env: { API_TOKEN: model.value } });
  await writeFile(join(f.options.configDir, 'settings.json'), settings);
  await mkdir(join(f.workingDirectory, '.claude'));
  await writeFile(join(f.workingDirectory, '.claude', 'settings.local.json'), settings);
  await writeFile(join(f.workingDirectory, '.claude', 'settings.json'), settings);
  const result = await f.discover();
  assert.equal(result.kind, 'available');
  assert.deepEqual(result.menu.models, [model]);
});

for (const source of ['declared', 'reported']) {
  test(`the discovery menu never publishes a ${source} secret as a model`, async t => {
    const f = await fixture(t, source === 'declared' ? { options: { extraSecretValues: [model.value] } } : {
      settings: { effective: { env: { API_TOKEN: model.value } }, sources: [] },
    });
    const result = await f.discover();
    assert.equal(result.kind, 'unavailable');
    assert.equal(result.reason.code, 'denied');
    assert.ok(!JSON.stringify(result).includes(model.value));
  });
}

test('withholding a protected result subtype preserves the original terminal and cleanup', { timeout: 10_000 }, async t => {
  let approved: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const f = await fixture(t, { login: true, options: { extraSecretValues: ['success'], readApproval: () => approved },
    steps: [{ awaitUser: 'prompt' }, { write: terminal('prompt', 1) }] });
  const discovery = await f.discover();
  assert.equal(discovery.kind, 'available');
  const prepared = f.prepare(discovery);
  assert.equal(prepared.kind, 'ready');
  approved = prepared.launch.approval;
  const session = await f.instance.adapter.createSession({
    sessionId, workingDirectory: f.workingDirectory, configuration: prepared.launch.sessionConfiguration, onBindingCreated() {},
  });
  const outputs = await Array.fromAsync(session.startTurn({
    turnId: parseAgentTurnId('masked-result'), interactionMode: prepared.launch.interactionMode, parts: [{ type: 'text', text: 'Review.' }],
  }).outputs);
  assert.deepEqual(outputs.flatMap(o => o.kind === 'event' && o.event.type === 'turn.completed' ? [o.event.payload.outcome] : []), ['completed']);
  await session.close({ reason: 'shutdown' });
  await f.dispose();
  const receipt = parseClaudeCodeControlReceipt(prepared.launch.receipt());
  assert.deepEqual([receipt.send, receipt.terminal, receipt.cleanup], ['settled', 'completed', 'confirmed']);
  assert.deepEqual([receipt.invalidation?.phase, receipt.invalidation?.field], ['observe', 'terminalSubtype']);
  assert.ok(receipt.observations.some(fact => fact.kind === 'conflict' && fact.field === 'terminalSubtype'));
  assert.ok(!JSON.stringify({ outputs, receipt }).includes('success'));
});

function controlAnswers(traffic: readonly { in?: string }[]) {
  return traffic.flatMap(line => {
    const frame = line.in ? JSON.parse(line.in) as { type: string; response: { request_id: string; response: Record<string, unknown> } } : undefined;
    return frame?.type === 'control_response' ? [frame.response] : [];
  });
}

async function refusePriorActivity(t: TestContext, prior: ScriptedClaudeCodePeerStep[], context?: Record<string, unknown>) {
  let approved: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const f = await fixture(t, {
    login: true, options: { readApproval: () => approved }, context,
    steps: [{ awaitControl: 'get_settings' }, ...prior, { respond: 'get_settings' }],
  });
  const discovery = await f.discover();
  assert.equal(discovery.kind, 'available');
  const prepared = f.prepare(discovery);
  assert.equal(prepared.kind, 'ready');
  const { launch } = prepared;
  approved = launch.approval;
  let bound = false;
  await assert.rejects(async () => f.instance.adapter.createSession({
    sessionId, workingDirectory: f.workingDirectory, configuration: launch.sessionConfiguration,
    onBindingCreated() { bound = true; },
  }));
  assert.equal(bound, false);
  await f.dispose();
  const receipt = parseClaudeCodeControlReceipt(launch.receipt());
  assert.equal(receipt.send, 'refused');
  assert.equal(receipt.invalidation?.code, 'mismatch');
  assert.equal(receipt.cleanup, 'confirmed');
  assert.deepEqual(receipt.ids, {});
  const traffic = await readTraffic(f.executable.traffic);
  assert.deepEqual(userFramesIn(traffic), []);
  return traffic;
}

test('a prior primary result during opening blocks binding and leaves the scripted peer no prompt', async t => {
  await refusePriorActivity(t, [{ write: terminal('prior', 1) }]);
});

test('the installed SDK forwards earlier goal and summary activity before binding', async t => {
  for (const frame of [
    { type: 'active_goal', value: { condition: 'Finish', iterations: 1, set_at: 100, tokens_at_start: 0 } },
    { type: 'system', subtype: 'post_turn_summary', summarizes_uuid: peerUuid(1),
      status_category: 'done', status_detail: 'Finished', needs_action: 'none' },
    { type: 'system', subtype: 'task_summary', detail: 'Working' },
  ]) await refusePriorActivity(t, [{ write: { ...frame, session_id: PEER_SESSION, uuid: peerUuid(2) } }]);
});

test('prior assistant output reported by the startup context summary prevents binding and input', async t => {
  await refusePriorActivity(t, [], {
    apiUsage: { input_tokens: 2, output_tokens: 4, cache_creation_input_tokens: 6310, cache_read_input_tokens: 13517 },
  });
});

test('a primary tool callback during opening is denied before binding or user input', { timeout: 10_000 }, async t => {
  const request = { subtype: 'can_use_tool', tool_use_id: 'read', tool_name: 'Read', input: { file_path: 'sample' } };
  const traffic = await refusePriorActivity(t, [
    { write: { type: 'control_request', request_id: peerUuid(1), request } }, { awaitReply: peerUuid(1) },
  ]);
  const answer = controlAnswers(traffic).at(-1);
  assert.equal(answer?.request_id, peerUuid(1));
  assert.equal(answer?.response?.behavior, 'deny');
});

test('explicit Fast opt-out refuses an active initialize report before binding or sending input', async t => {
  let approved: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const f = await fixture(t, {
    login: true, options: { readApproval: () => approved },
    overrides: { models: [{ ...model, supportsFastMode: true }], fast_mode_state: 'on' },
  });
  const discovery = await f.discover();
  assert.equal(discovery.kind, 'available');
  const prepared = f.prepare(discovery, { fastMode: false });
  assert.equal(prepared.kind, 'ready');
  const { launch } = prepared;
  approved = launch.approval;
  let bound = false;
  await assert.rejects(async () => f.instance.adapter.createSession({
    sessionId, workingDirectory: f.workingDirectory, configuration: launch.sessionConfiguration,
    onBindingCreated() { bound = true; },
  }));
  assert.equal(bound, false);
  await f.dispose();
  const receipt = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(launch.receipt())));
  assert.equal(receipt.send, 'refused');
  assert.equal(receipt.refusal?.code, 'mismatch');
  assert.equal(receipt.refusal?.field, 'fastMode');
  assert.ok(receipt.observations.some(fact => fact.kind === 'reported' && fact.field === 'fastModeState' && fact.value === 'on'));
  assert.equal(receipt.cleanup, 'confirmed');
  assert.deepEqual(userFramesIn(await readTraffic(f.executable.traffic)), []);
});

for (const drift of [false, true]) {
  test(`authorized opening rechecks the login before binding (${drift ? 'changed' : 'same'} identity)`, async t => {
    let approved: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
    const f = await fixture(t, { login: true, options: { readApproval: () => approved } });
    const discovery = await f.discover();
    assert.equal(discovery.kind, 'available');
    const result = f.prepare(discovery);
    assert.equal(result.kind, 'ready');
    const { launch } = result;
    approved = launch.approval;
    if (drift) {
      const path = f.executable.environment.SCRIPTED_CLAUDE_BEHAVIOR!;
      const scenario = await readFile(path, 'utf8');
      await writeFile(path, scenario.replace(loginAccount.email, 'changed@example.invalid'));
    }
    const bindings: unknown[] = [];
    const open = async () => f.instance.adapter.createSession({
      sessionId, workingDirectory: f.workingDirectory, configuration: launch.sessionConfiguration,
      onBindingCreated: binding => bindings.push(binding),
    });
    if (drift) {
      await assert.rejects(open);
      assert.deepEqual(bindings, []);
      assert.equal(launch.receipt().send, 'refused');
    } else {
      const session = await open();
      assert.equal(bindings.length, 1);
      assert.equal(launch.receipt().send, 'prepared');
      await session.close({ reason: 'shutdown' });
    }
    await f.dispose();
    assert.equal(launch.receipt().cleanup, 'confirmed');
    assert.ok(!JSON.stringify(launch.receipt()).includes('example.invalid'));
    const launches = await readTraffic<{ argv: string[] }>(f.executable.log);
    assert.equal(launches.length, 2);
    assert.equal(new Set(launches.map(entry => entry.argv.find(arg => arg.startsWith('--session-id=')))).size, 2);
    assert.deepEqual(userFramesIn(await readTraffic(f.executable.traffic)), []);
  });
}

for (const settings of [{ effective: {} }, { sources: 'none' }, { sources: [{ source: 'projectSettings', settings: {} }] }]) {
  test(`discovery refuses missing, malformed or unapproved settings sources (${JSON.stringify(settings)})`, async t => {
    const f = await fixture(t, { settings });
    const result = await f.discover();
    assert.equal(result.kind, 'unavailable');
    assert.deepEqual(userFramesIn(await readTraffic(f.executable.traffic)), []);
  });
}

for (const [name, models] of [['absent', undefined], ['empty', []], ['malformed', null]] as const) {
  test(`supportedModels only supplies an independent menu when initialization omits models (${name})`, async t => {
    let reads = 0;
    const f = await fixture(t, { overrides: { models }, options: {
      sdk: async () => ({
        version: 'test',
        query(input) {
          const query = sdk.query(input);
          query.supportedModels = async () => {
            reads++;
            return [{ ...model, description: 'Scripted model', supportedEffortLevels: ['low', 'high'] }];
          };
          return query;
        },
      }),
    } });
    const result = await f.discover();
    assert.equal(reads, models === undefined ? 1 : 0);
    if (models === undefined) {
      assert.equal(result.kind, 'available', JSON.stringify(result));
      assert.deepEqual(result.menu.models, [model]);
    } else {
      assert.equal(result.kind, 'unavailable');
    }
  });
}

test('caller cancellation during SDK loading cannot leave a deferred query behind', async t => {
  const loading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let queried = false;
  const f = await fixture(t, { options: {
    sdk: async () => {
      loading.resolve();
      await release.promise;
      return { version: 'test', query: () => { queried = true; } };
    },
  } });
  const caller = new AbortController();
  const pending = f.discover(caller.signal);
  await loading.promise;
  caller.abort();
  const result = await pending;
  assert.equal(result.kind, 'unavailable');
  assert.equal(result.reason.code, 'canceled');
  await f.dispose();
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queried, false);
  assert.deepEqual(await readTraffic(f.executable.log), []);
});

function answer(request: AgentRequest, accept: boolean): AgentRequestResolution {
  const { requestId } = request;
  if (request.requestKind === 'approval') {
    const option = request.options.find(option => option.optionId === (accept ? 'allow-once' : 'deny'));
    assert.ok(option);
    return { requestKind: 'approval', requestId, disposition: 'selected', optionId: option.optionId };
  }
  const field = request.fields[0]!;
  if (!accept && field.fieldId === 'continue') return { requestKind: 'elicitation', requestId, disposition: 'canceled' };
  assert.equal(field.kind, 'confirmation');
  return { requestKind: 'elicitation', requestId, disposition: 'answered',
    answers: [{ fieldId: field.fieldId, kind: 'confirmation', confirmed: accept }] };
}

for (const change of [
  'none', 'revoke', 'revision', 'withdraw in callback', 'revoke during approval read', 'plans replaced',
  'explicit host', 'unexpected tool callback', 'unexpected MCP elicitation',
] as const) {
  test(`pending approvals honor consent at native handoff (${change})`, { timeout: 15_000 }, async t => {
    const tool = { subtype: 'can_use_tool', tool_use_id: 'tool', tool_name: 'Read', input: { file_path: 'sample' } };
    const mcp = { subtype: 'elicitation', mcp_server_name: 'fixture', message: 'Confirm?', requested_schema: { type: 'object', properties: {} } };
    const dialog = { subtype: 'request_user_dialog', dialog_kind: 'auto_mode_server_fallback', payload: { title: 'Confirm?' } };
    const unexpected = change === 'unexpected tool callback' || change === 'unexpected MCP elicitation';
    const permissionPrompts = unexpected ? 'none' : change === 'explicit host' ? 'host' : undefined;
    // A dialog alone does not contradict 'none'. Exercise both possible first violations independently.
    const requests = !unexpected ? [tool, mcp, dialog]
      : change === 'unexpected tool callback' ? [dialog, tool, mcp] : [dialog, mcp, tool];
    const allowed = (index: number) => change === 'none' || change === 'explicit host' || (unexpected && index === 0);
    let authority = 'original';
    let approved: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
    let onRead: (() => void) | undefined;
    const home = await temporaryDirectory(t);
    const plansDirectory = join(home, 'project', 'private-plans');
    if (change === 'plans replaced') await mkdir(plansDirectory, { recursive: true, mode: 0o700 });
    const f = await fixture(t, {
      login: true, home, options: {
        readApproval: () => { onRead?.(); return approved; }, readAuthority: () => authority,
        ...(change === 'plans replaced' && {
          sourcePolicy: { ...sourcePolicy, plansDirectory: 'registered' }, approvedSources: { plansDirectory },
        }),
      },
      steps: [
        { awaitUser: 'prompt' },
        ...requests.flatMap((request, i) => [
          { write: { type: 'control_request', request_id: peerUuid(i), request } }, { awaitReply: peerUuid(i) },
        ]),
        { write: terminal('prompt', 1) },
      ],
    });
    const discovery = await f.discover();
    assert.equal(discovery.kind, 'available');
    const prepared = f.prepare(discovery, permissionPrompts ? { permissionPrompts } : {});
    assert.equal(prepared.kind, 'ready');
    const { launch } = prepared;
    approved = launch.approval;
    const session = await f.instance.adapter.createSession({
      sessionId, workingDirectory: f.workingDirectory, configuration: launch.sessionConfiguration,
      onBindingCreated() {},
    });
    const execution = session.startTurn({
      turnId: parseAgentTurnId('controlled-request'), interactionMode: launch.interactionMode, parts: [{ type: 'text', text: 'Review.' }],
    });
    let opened = 0;
    for await (const output of execution.outputs) {
      if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
      const request = output.event.payload.request;
      const index = opened++;
      if (unexpected) {
        assert.deepEqual(launch.receipt().invalidation, index === 0 ? undefined : controlReason('mismatch', 'observe', 'permissionPrompts'));
        assert.equal(controlAnswers(await readTraffic(f.executable.traffic)).length, index);
      }
      if (change === 'revoke') launch.revoke();
      if (change === 'revision') authority = 'changed';
      if (change === 'revoke during approval read') onRead = launch.revoke;
      if (change === 'plans replaced' && request.requestKind === 'approval') {
        await rename(plansDirectory, plansDirectory + '.prior');
        await mkdir(plansDirectory, { mode: 0o700 });
      }
      const result = await execution.resolveRequest({
        resolution: answer(request, true),
        onProviderExecutionStarted() { if (change === 'withdraw in callback') approved = null; },
      });
      if (allowed(index)) assert.equal(result.status, 'delivered');
      else {
        assert.equal(result.status, 'rejected');
        assert.equal(result.requestState, 'pending');
        assert.equal(result.error.code, 'claude_code_reply_not_authorized');
        assert.equal((await execution.resolveRequest({ resolution: answer(request, false) })).status, 'delivered');
      }
    }
    await session.close({ reason: 'shutdown' });
    await f.dispose();
    assert.equal(opened, requests.length);
    const traffic = await readTraffic(f.executable.traffic);
    assert.equal(userFramesIn(traffic).length, 1);
    const answers = controlAnswers(traffic);
    assert.deepEqual(answers.map(entry => entry.request_id), requests.map((_, i) => peerUuid(i)));
    for (const [i, request] of requests.entries()) {
      const { response } = answers[i]!;
      if (request === tool) assert.equal(response.behavior, allowed(i) ? 'allow' : 'deny');
      else if (request === mcp) assert.equal(response.action, allowed(i) ? 'accept' : 'decline');
      else assert.deepEqual(response, { behavior: 'completed', result: allowed(i) ? 'continue' : 'interrupt' });
    }
    const receipt = parseClaudeCodeControlReceipt(launch.receipt());
    if (unexpected || allowed(0)) {
      assert.deepEqual(receipt.invalidation, unexpected ? controlReason('mismatch', 'observe', 'permissionPrompts') : undefined);
    }
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.cleanup, 'confirmed');
  });
}
