// ------------------------------------------------------------------------------------------------
//                controls.ts - One disposable Grok probe and one fresh Agent Host session
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createAgentHost, createInMemoryAgentSessionStore } from '@agen-ai/agent-host';
import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import {
  GROK_BUILD_PROVIDER_KEY, parseGrokBuildControlReceipt, type GrokBuildControlReceipt, type GrokBuildControlSelection,
} from '@agen-ai/provider-grok-build';
import { createGrokBuildControlledProvider, type GrokBuildControlledProviderOptions } from '@agen-ai/provider-grok-build/node';
import { createScriptedGrokBuildProcess, type GrokBuildJson } from '@agen-ai/provider-grok-build/testing';

const model = 'grok-code';
const effort = 'effort-low';
const launchOptions = {
  permissionMode: 'default', disableWebSearch: true, disableMemory: true,
  disallowedTools: ['run_terminal_cmd'], denyRules: ['Edit'],
} as const;
const configOptions = [
  { id: 'model', type: 'select', name: 'Model', options: [{ value: model, name: 'Grok Code' }], currentValue: model },
  { id: 'reasoning_effort', type: 'select', name: 'Effort', options: [{ value: effort, name: 'Low' }], currentValue: effort },
];
const availableModels = [{ modelId: model, name: 'Grok Code', _meta: {
  supportsReasoningEffort: true, reasoningEffort: 'low', reasoningEfforts: [{ id: effort, value: 'low', default: true }],
} }];

export async function grokFixture(
  root: string, auth: string, cwd: string,
  { assigned, dropped, trust, autoCompactThresholdPercent }: {
    assigned?: boolean;
    dropped?: boolean;
    trust?: (reply: { result?: unknown; error?: unknown }) => void;
    autoCompactThresholdPercent?: number;
  } = {},
) {
  const binaryPath = join(root, 'grok');
  // The option is accepted at the root but absent from help. Log argument boundaries
  // so a missing prefix, duplicate, misplaced flag or unflagged retry fails the proof.
  await writeFile(binaryPath, `#!/bin/sh
umask 077
printf '%s\\n' "$#" "$@" >> "$0.probes"
if [ "$1" = '--no-auto-update' ]; then shift; fi
case "$*" in
  --version) echo 'grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]' ;;
  --help) echo '  --permission-mode <MODE>
       Permission mode [possible values: default, acceptEdits, auto, dontAsk, bypassPermissions, plan]
  --disable-web-search
  --no-memory
  --no-subagents
  --no-plan
  --sandbox <PROFILE>
  --tools <TOOLS>
  --disallowed-tools <TOOLS>
  --deny <RULE>' ;;
  'agent --help') echo '   --no-leader' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const opened: string[] = [];
  const closed: string[] = [];
  let resident: string | undefined;
  let pendingUpdate = false;
  const catalog = { currentModelId: model, availableModels };
  const peer = createScriptedGrokBuildProcess({
    initialize: {
      protocolVersion: 1, _meta: { agentVersion: '2.0.31', defaultAuthMethodId: auth },
      authMethods: [{ id: auth, name: 'Test route' }], agentCapabilities: { sessionCapabilities: { close: {} } },
    },
    async onRequest({ method, params }, notify, reverse): Promise<GrokBuildJson | undefined> {
      const input = params as { _meta: { sessionId: string }; sessionId: string };
      switch (method) {
        case 'authenticate': return {};
        case '_x.ai/auth/info': return { methodId: auth, ...(auth === 'cached_token' && { principalId: 'test' }) };
        case '_x.ai/sessions/list':
          return { result: { sessions: resident ? [{
            sessionId: resident, cwd, origin: { kind: 'local' }, resident: true, activity: 'idle',
            modelId: model, reasoningEffort: 'low',
          }] : [] } };
        case 'session/new': {
          const sessionId = assigned ? randomUUID() : input._meta.sessionId;
          opened.push(sessionId);
          if (assigned) {
            resident = sessionId;
            notify('_x.ai/models/update', catalog);
            return { sessionId, configOptions, _meta: {
              currentWorkingDirectory: cwd, 'x.ai/sessionDetail': { sessionId, cwd, currentModelId: model },
            } };
          }
          if (trust && opened.length === 2) {
            trust(await reverse('_x.ai/folder_trust/request', { sessionId, cwd, workspace: cwd, configKinds: ['hooks'] }));
          }
          return { sessionId, configOptions };
        }
        case '_x.ai/session/info': {
          if (pendingUpdate && resident) {
            pendingUpdate = false;
            notify('session/update', { sessionId: resident, update: { sessionUpdate: 'config_option_update', configOptions } });
          }
          const context = { toolCallCount: 0, ...(autoCompactThresholdPercent !== undefined && { autoCompactThresholdPercent }) };
          return { result: { sessionId: input.sessionId, cwd, context, turnIndex: 0,
            ...(assigned && { turns: 0, heldPrompts: { state: 'reported', queued: [], received: [] } }),
            model: dropped && opened.length === 2 ? 'changed' : 'sample-low' } };
        }
        case '_x.ai/models/list': return { result: catalog };
        case 'session/set_config_option':
          pendingUpdate = !!assigned;
          return { configOptions };
        case 'session/close':
          closed.push(input.sessionId);
          if (resident === input.sessionId) resident = undefined;
          return assigned ? { _meta: { 'x.ai/closeOutcome': 'closed' } } : {};
        default: return undefined;
      }
    },
    async onPrompt() {
      return { stopReason: 'end_turn', _meta: { usage: {
        inputTokens: 12, outputTokens: 8, totalTokens: 20, cachedReadTokens: 4, cacheCreationTokens: 3,
        reasoningTokens: 2, modelCalls: 1, numTurns: 1, usageIsIncomplete: false,
      } } };
    },
  });
  function verifyAssigned(receipt: GrokBuildControlReceipt, trial: string) {
    assert.equal(opened.length, 2);
    assert.notEqual(opened[0], opened[1]);
    assert.notEqual(opened[1], trial);
    assert.deepEqual(closed, opened);
    assert.equal(peer.terminations.length, 2);
    assert.equal(receipt.ids.sessionId, opened[1]);
    const identity = receipt.fields.find(field => field.field === 'sessionIdentity');
    assert.equal(identity?.selected, 'provider-assigned');
    assert.equal(identity?.required, true);
    assert.equal(identity?.outcome, 'matched');
    assert.ok(receipt.observations.some(event => event.kind === 'reported' && event.field === 'sessionIdentity'
      && event.source === '_x.ai/sessions/list' && event.value === 'provider-assigned' && event.timing === 'before_input'));
    assert.ok(!receipt.observations.some(event => event.kind === 'sent' && event.field === 'reservationId'));
    const creates = peer.received.filter(frame => frame.method === 'session/new');
    for (const frame of creates) {
      const params = frame.params as { _meta?: object };
      assert.ok(!Object.hasOwn(params._meta ?? {}, 'sessionId'));
    }
    const prompts = peer.received.filter(frame => frame.method === 'session/prompt');
    assert.equal(prompts.length, 1);
    assert.equal((prompts[0]!.params as { sessionId: string }).sessionId, opened[1]);
    const beforePrompt = peer.received.slice(0, peer.received.indexOf(prompts[0]!));
    const reads = beforePrompt.filter(frame => frame.method === '_x.ai/sessions/list');
    for (const create of creates) {
      const start = beforePrompt.indexOf(create);
      const previousClose = beforePrompt.slice(0, start).findLastIndex(frame => frame.method === 'session/close');
      assert.ok(reads.some(frame => beforePrompt.indexOf(frame) > previousClose && beforePrompt.indexOf(frame) < start));
    }
    assert.ok(reads.filter(frame => beforePrompt.indexOf(frame) > beforePrompt.indexOf(creates[1]!)).length >= 2);
  }
  async function verifyProbes(prefix: readonly string[]) {
    const expected = [['--version'], ['--help'], ['agent', '--help']].flatMap(args => {
      const command = [...prefix, ...args];
      return [String(command.length), ...command];
    });
    assert.deepEqual((await readFile(binaryPath + '.probes', 'utf8')).split('\n'), [...expected, '']);
  }
  return { binaryPath, opened, closed, verifyAssigned, verifyProbes, ...peer };
}

// Keep the approved profile outside the workspace ancestry. Neither private file may be overwritten.
async function approveSettings(homePath: string, cwd: string) {
  const profile = join(homePath, 'config.toml');
  const project = join(cwd, '.grok', 'config.toml');
  const webSettings = { disableWebSearch: false, webFetch: false, searchAllowedDomains: ['example.invalid'] } as const;
  const session = 'disable_web_search = false\n[session]\nauto_compact_threshold_percent = 0\n'
    + '[features]\nweb_fetch = false\n[toolset.web_search]\nallowed_domains = ["example.invalid"]\n';
  const plugins = '[plugins]\ndisabled = []\n';
  await mkdir(join(cwd, '.grok'), { mode: 0o700 });
  await writeFile(profile, session, { flag: 'wx', mode: 0o600 });
  await writeFile(project, plugins, { flag: 'wx', mode: 0o600 });
  return {
    approvedSettings: { profile: { autoCompactThresholdPercent: 0, webSettings }, project: { disabledPlugins: [] } } as const,
    async verify(receipt: GrokBuildControlReceipt) {
      assert.equal(await readFile(profile, 'utf8'), session);
      assert.equal(await readFile(project, 'utf8'), plugins);
      const field = 'autoCompactThresholdPercent';
      const threshold = receipt.fields.find(row => row.field === field);
      assert.equal(threshold?.selected, 0);
      assert.equal(threshold?.required, true);
      assert.equal(threshold?.outcome, 'matched');
      const report = { kind: 'reported', field, timing: 'before_input', source: '_x.ai/session/info', value: 0 };
      assert.deepEqual(receipt.observations.filter(row => 'field' in row && row.field === field), [
        { kind: 'sent', field, timing: 'before_input', destination: 'session.auto_compact_threshold_percent', value: 0 },
        report, report,
      ]);
    },
  };
}

type Scenario = 'matched' | 'changed' | 'assigned';

async function verifyLaunch(cli: Awaited<ReturnType<typeof grokFixture>>, scenario: Scenario, receipt: GrokBuildControlReceipt) {
  const isolated = scenario === 'assigned';
  const prefix = isolated ? ['--no-auto-update'] : [];
  const stdio = [...(isolated ? ['--sandbox', 'workspace'] : []), 'agent', '--no-leader', 'stdio'];
  const mode = ['--permission-mode', 'default'];
  const flags = scenario === 'assigned' ? ['--tools', 'read_file,grep'] : scenario === 'changed' ? mode : [
    ...mode, '--disable-web-search', '--no-memory', '--disallowed-tools', 'run_terminal_cmd', '--deny', 'Edit',
  ];
  await cli.verifyProbes(prefix);
  assert.deepEqual(cli.launches.map(launch => launch.args), [[...prefix, ...stdio], [...prefix, ...flags, ...stdio]]);
  assert.equal(receipt.schemaRevision, 6);
  const policy = receipt.fields.find(row => row.field === 'noAutoUpdate');
  assert.ok(policy);
  assert.equal(policy.selected, isolated ? true : undefined);
  assert.equal(policy.required, false);
  assert.equal(policy.outcome, 'unavailable');
  const sent = receipt.observations.filter(event => event.kind === 'sent');
  const marker = { kind: 'sent', field: 'noAutoUpdate', timing: 'before_input', destination: 'launch.noAutoUpdate', value: true };
  assert.deepEqual(sent.filter(event => event.field === 'noAutoUpdate'), isolated ? [marker] : []);
  const web = receipt.fields.find(row => row.field === 'webSettings');
  assert.ok(web);
  assert.equal(web.selected, isolated ? 'registered' : undefined);
  assert.equal(web.required, false);
  assert.equal(web.outcome, 'unavailable');
  assert.equal(web.reason, isolated ? 'missing' : 'inherited');
  const profile = { kind: 'sent', field: 'webSettings', timing: 'before_input', destination: 'profile.webSettings', value: 'registered' };
  assert.deepEqual(receipt.observations.filter(row => 'field' in row && row.field === 'webSettings'), isolated ? [profile] : []);
  if (isolated) {
    assert.deepEqual(sent[0], marker);
    assert.deepEqual(sent[1], { ...marker, field: 'tools', destination: 'launch.tools', value: ['read_file', 'grep'] });
    assert.deepEqual(sent[2], { ...marker, field: 'sandboxProfile', destination: 'launch.sandboxProfile', value: 'workspace' });
    assert.equal(sent[3]?.field, 'autoCompactThresholdPercent');
    assert.deepEqual(sent[4], profile);
  }
  for (const [field, value] of Object.entries(launchOptions)) {
    const selected = scenario === 'matched' || (scenario === 'changed' && field === 'permissionMode');
    const evidence = receipt.fields.find(row => row.field === field);
    assert.ok(evidence);
    assert.equal(evidence.required, false);
    assert.equal(evidence.outcome, 'unavailable');
    assert.equal(evidence.reason, selected ? 'missing' : 'inherited');
    assert.deepEqual(evidence.selected, selected ? value : undefined);
    assert.deepEqual(receipt.observations.filter(row => 'field' in row && row.field === field), selected ? [
      { kind: 'sent', field, timing: 'before_input', destination: 'launch.' + field, value },
    ] : []);
  }
}

export async function grokTrial(root: string, scenario: Scenario, route: 'api-key' | 'harness-login') {
  const workingDirectory = join(root, 'trial');
  const matched = scenario !== 'changed';
  const assigned = scenario === 'assigned';
  const homePath = join(root, assigned ? 'grok-home' : '.grok');
  await mkdir(workingDirectory, { mode: 0o700 });
  await mkdir(homePath, { mode: 0o700 });
  if (assigned) {
    for (const path of [root, homePath, workingDirectory]) {
      assert.equal(await realpath(path), path);
      assert.equal((await stat(path)).mode & 0o777, 0o700);
    }
  }
  const marker = randomUUID();
  const settings = assigned ? await approveSettings(homePath, workingDirectory) : undefined;
  const cli = await grokFixture(root, route === 'api-key' ? 'xai.api_key' : 'cached_token', workingDirectory, {
    dropped: !matched, assigned, ...(assigned && { autoCompactThresholdPercent: 0 }),
  });
  // These IDs and checks belong only to the scripted peer. No OS enforcement is inferred.
  const sandbox: NonNullable<GrokBuildControlledProviderOptions['sandbox']> = {
    profile: 'workspace',
    verify(scope) {
      const expected = scope.phase === 'discovery' ? 101 : 102;
      return { process: scope.pid === expected && scope.workingDirectory === workingDirectory,
        tools: scope.profile === 'workspace' && scope.platform === process.platform };
    },
  };
  const options = {
    credentials: route === 'api-key' ? { apiKey: marker } : 'harness-login', homePath, env: { HOME: root },
    ...(settings && { sandbox, sessionIdentity: 'provider-assigned', noAutoUpdate: true, approvedSettings: settings.approvedSettings } as const),
    binaryPath: cli.binaryPath, clientInfo: { name: 'example', version: '1.0.0' },
    processFactory(input: Parameters<typeof cli.processFactory>[0]) {
      const child = cli.processFactory(input);
      return assigned ? { ...child, pid: 100 + cli.launches.length } : child;
    },
    readAuthority: () => assigned ? 'approved-isolated-grok-probe' : 'approved-account-and-sources',
  } as const;
  const selection: GrokBuildControlSelection = assigned
    ? { sessionIdentity: 'provider-assigned', model, effort, autoCompactThresholdPercent: 0, noAutoUpdate: true,
      sandboxProfile: 'workspace', tools: ['read_file', 'grep'], webSettings: 'registered' }
    : { reservationId: randomUUID(), model, effort, ...(matched ? launchOptions : { permissionMode: 'default' }) };
  return {
    cli, workingDirectory, options, selection, model, effort,
    async verify(receipt: GrokBuildControlReceipt, sessionId: string, text: string) {
      const json = JSON.stringify(receipt);
      for (const secret of [marker, root, text]) assert.equal(json.includes(secret), false);
      assert.doesNotMatch(json, /example\.invalid|searchAllowedDomains|webFetch|allowed_domains/u);
      assert.equal(receipt.cleanup, 'confirmed');
      assert.equal(receipt.runtime?.route, route);
      await verifyLaunch(cli, scenario, receipt);
      if (settings) {
        cli.verifyAssigned(receipt, sessionId);
        for (const launch of cli.launches) {
          assert.equal(launch.env.HOME, root);
          assert.equal(launch.env.GROK_HOME, homePath);
        }
        await settings.verify(receipt);
      }
    },
  };
}

export async function verifyControls(root: string, scenario: Scenario) {
  const instanceId = parseAgentInstanceId('grok-local');
  const sessionId = parseAgentSessionId('grok-approved');
  const matched = scenario !== 'changed';
  const assigned = scenario === 'assigned';
  const { cli, workingDirectory, options, selection, verify } = await grokTrial(root, scenario, matched ? 'api-key' : 'harness-login');
  let approval: ReturnType<GrokBuildControlledProviderOptions['readApproval']> = null;
  const provider = createGrokBuildControlledProvider({
    ...options, version: 1,
    readApproval: scope => scope.sessionId === sessionId && scope.instanceId === instanceId
      && scope.workingDirectory === workingDirectory ? approval : null,
  });
  const store = createInMemoryAgentSessionStore();
  const host = await createAgentHost({
    store,
    drivers: [provider.driver], instances: [{ instanceId, providerKey: GROK_BUILD_PROVIDER_KEY, driverConfiguration: {} }],
  });
  const launch = await (async () => {
    const discovery = await provider.discover({ instanceId, workingDirectory });
    if (discovery.kind !== 'available') throw new Error(JSON.stringify(discovery.reason));
    assert.equal(discovery.menu.sessionIdentity ?? 'reserved', assigned ? 'provider-assigned' : 'reserved');
    assert.equal(discovery.menu.noAutoUpdate, assigned ? true : undefined);
    assert.equal(discovery.menu.webSettings, assigned ? 'registered' : undefined);
    assert.doesNotMatch(JSON.stringify(discovery.menu), /example\.invalid|searchAllowedDomains|webFetch|allowed_domains/u);
    const row = discovery.menu.models.find(item => item.id === model);
    assert.ok(row && row.efforts.some(item => item.id === effort));
    assert.equal(row.autoCompactThresholdPercent, assigned ? 0 : undefined);
    assert.deepEqual(cli.closed, cli.opened);
    // A Trial cannot opt in after an ordinary probe or silently drop a preapproved flag.
    const { noAutoUpdate, ...rest } = selection;
    const mismatch = provider.prepare({
      discovery, sessionId, selection: noAutoUpdate ? rest : { ...rest, noAutoUpdate: true }, expiresAtMs: Date.now() + 60_000,
    });
    assert.equal(mismatch.kind, 'rejected');
    assert.equal(mismatch.reason.phase, 'prepare');
    assert.equal(mismatch.reason.code, 'stale');
    assert.equal(mismatch.reason.field, 'noAutoUpdate');
    assert.equal(mismatch.receipt.send, 'refused');
    if (assigned) {
      const { webSettings, ...omitted } = selection;
      assert.equal(webSettings, 'registered');
      const missing = provider.prepare({ discovery, sessionId, selection: omitted, expiresAtMs: Date.now() + 60_000 });
      assert.equal(missing.kind, 'rejected');
      assert.equal(missing.reason.phase, 'prepare');
      assert.equal(missing.reason.code, 'stale');
      assert.equal(missing.reason.field, 'webSettings');
      assert.equal(parseGrokBuildControlReceipt(missing.receipt).send, 'refused');
    }
    assert.equal(cli.launches.length, 1);
    assert.ok(!cli.received.some(frame => frame.method === 'session/prompt'));
    if (scenario === 'matched') {
      assert.ok(discovery.menu.permissionModes.includes('plan'));
      assert.ok(discovery.menu.launchOptions?.includes('disablePlan'));
      const request = { discovery, sessionId, selection, expiresAtMs: Date.now() + 60_000 };
      const impossible = provider.prepare({ ...request, requireBeforeInput: ['disableWebSearch'] });
      assert.equal(impossible.kind, 'rejected');
      assert.equal(impossible.reason.code, 'unsupported');
      assert.equal(impossible.reason.field, 'disableWebSearch');
      const incompatible = provider.prepare({
        ...request, selection: { ...selection, permissionMode: 'plan', disablePlan: true },
      });
      assert.equal(incompatible.kind, 'rejected');
      assert.equal(incompatible.reason.code, 'invalid');
      assert.equal(incompatible.reason.field, 'disablePlan');
      for (const result of [impossible, incompatible]) {
        assert.equal(result.reason.phase, 'prepare');
        assert.equal(result.receipt.send, 'refused');
      }
      assert.equal(cli.launches.length, 1);
      assert.ok(!cli.received.some(frame => frame.method === 'session/prompt'));
    }
    const prepared = provider.prepare({
      discovery, sessionId, selection,
      requireBeforeInput: assigned
        ? ['sessionIdentity', 'model', 'samplingModel', 'effort', 'autoCompactThresholdPercent']
        : ['reservationId', 'model', 'samplingModel', 'effort'],
      expiresAtMs: Date.now() + 60_000,
    });
    if (prepared.kind !== 'ready') throw new Error(JSON.stringify(prepared.reason));
    return prepared.launch;
  })().catch(async error => { await host.dispose(); throw error; });
  const text = 'Complete the local fixture.';
  try {
    assert.deepEqual(launch.proposal.selection, selection);
    // Return this exact handle only after the operator consents to the proposal.
    approval = launch.approval;
    const opening = host.openSession({ instanceId, sessionId, cwd: workingDirectory, configuration: launch.configuration });
    if (matched) {
      const session = await opening;
      try {
        assert.equal((await store.load(sessionId))?.binding.conversationId, cli.opened[1]);
        assert.equal(launch.receipt().ids.sessionId, cli.opened[1]);
        assert.ok(!cli.received.some(frame => frame.method === 'session/prompt'));
        const result = await session.run({ interactionMode: launch.interactionMode, parts: [{ type: 'text', text }] });
        assert.equal(result.outcome, 'completed');
      } finally { await session.close(); }
    } else await assert.rejects(opening);
  } finally { await host.dispose(); }
  const prompts = cli.received.filter(frame => frame.method === 'session/prompt').length;
  assert.equal(prompts, matched ? 1 : 0);
  assert.equal(cli.terminations.length, 2);
  if (!assigned) assert.equal(cli.opened[1], selection.reservationId);
  assert.notEqual(cli.opened[0], cli.opened[1]);
  assert.deepEqual(cli.closed, cli.opened);
  const receipt = parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(launch.receipt())));
  await verify(receipt, sessionId, text);
  if (matched) {
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.invalidation, undefined);
    assert.equal(receipt.ids.sessionId, cli.opened[1]);
    assert.equal(receipt.fields.find(field => field.field === 'model')?.outcome, 'matched');
  } else assert.equal(receipt.send, 'refused');
  return { receipt, report: { prompts, send: receipt.send, cleanup: receipt.cleanup } };
}
