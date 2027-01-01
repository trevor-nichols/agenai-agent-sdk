// ------------------------------------------------------------------------------------------------
//                controlledUpdatePolicy.ts - Isolated Grok probes, process arguments and Trial consent
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, type AgentSessionId } from '@agen-ai/agent-protocol';
import type { MaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import type { GrokBuildControlReceipt, GrokBuildControlSelection } from '../../src/index.js';
import {
  createGrokBuildControlledProvider, createGrokBuildProviderDriver, type GrokBuildControlledProvider,
} from '../../src/node/index.js';
import { createScriptedGrokBuildProcess, type GrokBuildPeer } from '../../src/testing/index.js';
import { launchHelp, type LaunchTrial } from './controlledLaunchOptions.js';

export type UpdateTrial = LaunchTrial & {
  noAutoUpdate?: true;
  fault?: 'denied' | 'reject prefix' | 'empty help' | 'unknown CLI version' | 'missing ACP version'
    | 'probe version conflict' | 'trial version conflict';
};

const flag = '--no-auto-update';
const field = 'noAutoUpdate';
const sent = { kind: 'sent', field, destination: 'launch.noAutoUpdate', value: true, timing: 'before_input' };
const base = ['agent', '--no-leader', 'stdio'];
const commands = [['--version'], ['--help'], ['agent', '--help']];
const isolated = commands.map(args => [flag, ...args]);

/** The native switch can be accepted without being listed in help. Record arguments before parsing the switch. */
export function installControlledProbe(binaryPath: string, trial: UpdateTrial) {
  const version = trial.fault === 'unknown CLI version' ? 'grok unknown' : 'grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]';
  const root = trial.fault === 'empty help' ? '' : trial.planOnly ? '  --no-plan' : launchHelp;
  writeFileSync(binaryPath, `#!/bin/sh
[ -z "$XAI_API_KEY" ] || exit 8
(IFS='|'; printf '%s\\n' "$*") >> "$0.probes"
if [ "$1" = "${flag}" ]; then ${trial.fault === 'reject prefix' ? 'exit 2' : 'shift'}; fi
case "$*" in
  --version) echo '${version}' ;;
  --help) echo '${root}' ;;
  'agent --help') echo '  --no-leader' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const log = binaryPath + '.probes';
  return () => existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n').map(line => line.split('|')) : [];
}

type ProcessLog = { probes: () => string[][]; peer: GrokBuildPeer };
type Fixture = ProcessLog & {
  provider: GrokBuildControlledProvider;
  instance: Pick<MaterializedAgentProviderInstance, 'dispose'>;
  sessionId: AgentSessionId;
  binaryPath: string;
  profile: string;
};
export type Discover = (t: TestContext, trial: UpdateTrial) => Promise<Fixture & {
  discovery: Awaited<ReturnType<GrokBuildControlledProvider['discover']>>;
}>;
export type Prepare = (t: TestContext, trial: UpdateTrial) => Promise<Fixture & {
  open: () => Promise<unknown>;
  approve: (handle: null) => void;
  launch: { revoke: () => void; proposal: { selection: GrokBuildControlSelection } };
  receipt: () => GrokBuildControlReceipt;
}>;
export type Dispatch = (t: TestContext, trial: UpdateTrial, allowed: boolean) => Promise<ProcessLog & { result: GrokBuildControlReceipt }>;

function privateOptions(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'grok-update-policy-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const homePath = join(home, 'state');
  const cwd = join(home, 'trial');
  mkdirSync(homePath, { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  const binaryPath = join(home, 'grok');
  const probes = installControlledProbe(binaryPath, {});
  const peer = createScriptedGrokBuildProcess();
  const inputs = { binaryPath, homePath, env: { HOME: home }, clientInfo: { name: 'test', version: '1' },
    credentials: 'harness-login' as const, processFactory: peer.processFactory };
  return { cwd, peer, probes, inputs };
}

function noPrompt(peer: GrokBuildPeer) {
  assert.equal(peer.received.some(frame => frame.method === 'session/prompt'), false);
  assert.equal(peer.terminations.length, peer.launches.length);
}

export function testControlledUpdatePolicy(discover: Discover, prepare: Prepare, dispatch: Dispatch, selection: GrokBuildControlSelection) {
  test('only an explicit enumerable true authorizes Grok update suppression before discovery', t => {
    const { inputs, probes, peer } = privateOptions(t);
    const options = { ...inputs, version: 1 as const, readAuthority: () => 'test', readApproval: () => null };
    let reads = 0;
    for (const descriptor of [
      ...[false, null, undefined, 1, 'true'].map(value => ({ enumerable: true, value })),
      { value: true }, { enumerable: true, get() { reads++; return true; } },
    ]) {
      assert.throws(() => createGrokBuildControlledProvider(Object.defineProperty({ ...options }, field, descriptor)), TypeError);
    }
    assert.throws(() => createGrokBuildControlledProvider(Object.assign(Object.create({ noAutoUpdate: true }), options)), TypeError);
    assert.equal(reads, 0);
    assert.deepEqual(probes(), []);
    assert.deepEqual(peer.launches, []);
  });

  test('ordinary Grok sessions retain the native update policy', async t => {
    const { cwd, inputs, probes, peer } = privateOptions(t);
    const driver = createGrokBuildProviderDriver({ ...inputs, catalogWorkingDirectory: cwd });
    const instance = await driver.materialize({
      instanceId: parseAgentInstanceId('ordinary'), providerKey: driver.providerKey, driverConfiguration: {},
    });
    try {
      await instance.checkReadiness();
      const session = await instance.adapter.createSession({
        sessionId: parseAgentSessionId('ordinary'), workingDirectory: cwd, onBindingCreated() {},
        configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('ordinary'), catalogRevision: 1, selections: [] },
      });
      await session.close({ reason: 'shutdown' });
    } finally { await instance.dispose(); }
    assert.deepEqual(peer.launches.map(launch => launch.args), [['agent', 'stdio'], ['agent', 'stdio']]);
    assert.deepEqual(probes(), [['--version']]);
    noPrompt(peer);
  });

  for (const apiKey of [false, true]) {
    const route = apiKey ? 'api-key' : 'harness-login';
    test(`${route} scopes the hidden Grok update switch to three probes and both approved ACP processes`, async t => {
      const preferences = { permissionMode: 'default', disableMemory: true, denyRules: ['Edit'] } as const;
      const approvedSettings = { profile: { autoCompactThresholdPercent: 0 } } as const;
      const [explicit, inherited] = await Promise.all([
        dispatch(t, { apiKey, reserved: apiKey, preferences, approvedSettings, noAutoUpdate: true }, true),
        dispatch(t, { apiKey, reserved: !apiKey }, true),
      ]);
      assert.deepEqual(explicit.probes(), isolated);
      assert.deepEqual(inherited.probes(), commands);
      assert.deepEqual(explicit.peer.launches.map(entry => entry.args), [
        [flag, ...base], [flag, '--permission-mode', 'default', '--no-memory', '--deny', 'Edit', ...base],
      ]);
      assert.deepEqual(inherited.peer.launches.map(entry => entry.args), [base, base]);
      assert.notEqual(explicit.peer.launches[0]!.env.HOME, inherited.peer.launches[0]!.env.HOME);
      const { HOME, GROK_HOME } = explicit.peer.launches[0]!.env;
      assert.equal(existsSync(join(HOME!, '.grok', 'config.toml')), false);
      assert.equal(readFileSync(join(GROK_HOME!, 'config.toml'), 'utf8'), '[session]\nauto_compact_threshold_percent = 0\n');
      assert.equal(explicit.result.runtime?.route, route);
      assert.equal(explicit.result.runtime?.version, '2.0.31');
      assert.deepEqual(explicit.result.observations[0], sent);
      assert.deepEqual(explicit.result.observations.flatMap(fact => fact.kind === 'sent' ? [fact.field] : []).slice(0, 5),
        [field, 'permissionMode', 'disableMemory', 'denyRules', 'autoCompactThresholdPercent']);
      assert.equal(explicit.result.fields.find(row => row.field === field)?.outcome, 'unavailable');
      assert.equal(explicit.result.fields.find(row => row.field === 'autoCompactThresholdPercent')?.outcome, 'matched');
      assert.ok(!inherited.result.observations.some(fact => 'field' in fact && fact.field === field));
    });
  }

  test('an approved Grok Trial cannot add or drop update suppression after discovery', async t => {
    for (const authorized of [false, true]) {
      const { provider, instance, peer, discovery, sessionId, probes } = await discover(t, authorized ? { noAutoUpdate: true } : {});
      assert.equal(discovery.kind, 'available');
      assert.equal(Object.hasOwn(discovery.menu, field), authorized);
      const result = provider.prepare({ discovery, sessionId, expiresAtMs: Date.now() + 30_000,
        selection: authorized ? selection : { ...selection, noAutoUpdate: true } });
      assert.equal(result.kind, 'rejected');
      assert.equal(result.receipt.refusal?.code, 'stale');
      assert.equal(result.receipt.refusal?.field, field);
      await instance.dispose();
      assert.deepEqual(probes(), authorized ? isolated : commands);
      assert.equal(peer.launches.length, 1);
      noPrompt(peer);
    }
  });

  test('denied, unsupported or unverified Grok discovery never retries without the approved switch', async t => {
    for (const [fault, calls, processes] of [
      ['denied', 0, 0], ['reject prefix', 1, 0], ['unknown CLI version', 1, 0], ['empty help', 2, 0],
      ['missing ACP version', 3, 1], ['probe version conflict', 3, 1],
    ] as const) {
      const { discovery, probes, peer, instance } = await discover(t, { noAutoUpdate: true, fault });
      assert.equal(discovery.kind, 'unavailable', fault);
      assert.equal(await instance.dispose(), undefined);
      assert.deepEqual(probes(), isolated.slice(0, calls), fault);
      assert.deepEqual(peer.launches.map(entry => entry.args), processes ? [[flag, ...base]] : []);
      assert.equal(peer.received.some(frame => frame.method === 'session/new'), false);
      noPrompt(peer);
    }
  });

  test('a missing grant, revoked consent, changed executable or conflicting Trial version cannot send Grok input', async t => {
    for (const failure of ['absent', 'revoked', 'changed', 'trial version conflict'] as const) {
      const f = await prepare(t, { noAutoUpdate: true, ...(failure === 'trial version conflict' && { fault: failure }) });
      if (failure === 'absent') f.approve(null);
      if (failure === 'revoked') f.launch.revoke();
      if (failure === 'changed') appendFileSync(f.binaryPath, '# changed\n');
      await assert.rejects(f.open);
      assert.equal(await f.instance.dispose(), undefined);
      assert.deepEqual(f.probes(), isolated);
      const spawned = failure === 'trial version conflict';
      assert.deepEqual(f.peer.launches.map(entry => entry.args), spawned ? [[flag, ...base], [flag, ...base]] : [[flag, ...base]]);
      const receipt = f.receipt();
      assert.equal(receipt.send, 'refused');
      assert.equal(receipt.cleanup, 'confirmed');
      assert.deepEqual(receipt.observations.filter(fact => 'field' in fact && fact.field === field), spawned ? [sent] : []);
      assert.equal(f.peer.received.filter(frame => frame.method === 'session/new').length, 1);
      noPrompt(f.peer);
    }
  });

  test('Grok update evidence survives withdrawn approval and uncertain cleanup without replay', async t => {
    const withdrawn = await dispatch(t, { noAutoUpdate: true, withdraw: true }, false);
    const owed = await dispatch(t, { noAutoUpdate: true, closeUncertain: true }, true);
    for (const f of [withdrawn, owed]) {
      assert.deepEqual(f.probes(), isolated);
      assert.deepEqual(f.peer.launches.map(entry => entry.args), [[flag, ...base], [flag, ...base]]);
      assert.deepEqual(f.result.observations.filter(fact => 'field' in fact && fact.field === field), [sent]);
    }
  });
}
