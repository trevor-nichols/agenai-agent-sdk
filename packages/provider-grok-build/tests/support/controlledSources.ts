// ------------------------------------------------------------------------------------------------
//                controlledSources.ts - Native extension registration across discovery and Trial
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { GrokBuildJson as Json } from '../../src/testing/index.js';
import type { Discover, Dispatch, Prepare, UpdateTrial } from './controlledUpdatePolicy.js';
import { snapshotGrokBuildSettings } from '../../src/node/controls/approvedSettings.js';

export interface SourceTest {
  sources?: {
    setup(home: string): UpdateTrial;
    list(method: string, probe: boolean, final: boolean, sessionId: string): Json;
  };
}

type Run<F extends Discover | Prepare | Dispatch> = (t: TestContext, trial: UpdateTrial & SourceTest,
  ...args: F extends Dispatch ? [boolean] : []) => ReturnType<F>;
type Fault = 'extra file' | 'link' | 'args' | 'ambient' | 'wrong agent' | 'missing skill' | 'disabled' | 'wrong command'
  | 'unresolved' | 'changed' | 'extra server' | 'partial';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const body = (name: string) => '---\nname: ' + name + '\ndescription: Local review\n---\nCheck changes.';
const executable = '#!/bin/sh\nexit 1\n';
const nativeSources = {
  allowDiscoveryAndTrial: true,
  plugin: { name: 'local-review', skills: [{ name: 'review', sha256: digest(body('review')) }],
    agents: [{ name: 'inspector', sha256: digest(body('inspector')) }] },
  postToolUse: { name: 'after-tool', sha256: digest(executable) },
  stdio: { name: 'local-server', sha256: digest(executable) },
} as const;

function fixture(fault?: Fault, apiKey = false, percent?: number) {
  let plugin = '';
  let profile = '';
  let hook = '';
  let command = '';
  const trial: UpdateTrial & SourceTest = {
    apiKey, reserved: apiKey, preferences: { nativeSources: 'registered' },
    approvedSettings: { profile: { nativeSources, ...(percent !== undefined && { autoCompactThresholdPercent: percent }) } },
    sources: {
      setup(home) {
        const root = join(home, 'approved-sources');
        profile = join(home, 'state');
        plugin = join(root, 'local-review');
        hook = join(root, 'after-tool');
        command = join(root, 'local-server');
        const skill = join(plugin, 'skills', 'review');
        mkdirSync(skill, { recursive: true, mode: 0o700 });
        mkdirSync(join(plugin, 'agents'), { mode: 0o700 });
        writeFileSync(join(skill, 'SKILL.md'), body('review'), { mode: 0o600 });
        writeFileSync(join(plugin, 'agents', 'inspector.md'), body('inspector'), { mode: 0o600 });
        writeFileSync(hook, executable, { mode: 0o700 });
        if (fault === 'link') symlinkSync(hook, command);
        else writeFileSync(command, executable, { mode: 0o700 });
        if (fault === 'extra file') writeFileSync(join(plugin, '.mcp.json'), '{}');
        if (fault === 'ambient') mkdirSync(join(profile, 'hooks'));
        return {
          profileText: '[plugins]\npaths = ["' + plugin + '"]\n[[hooks.PostToolUse]]\n[[hooks.PostToolUse.hooks]]\n'
            + 'type = "command"\ncommand = "' + hook + '"\n[mcp_servers.local-server]\ncommand = "' + command + '"\n'
            + (fault === 'args' ? 'args = ["unapproved"]\n' : '')
            + (percent === undefined ? '' : '[session]\nauto_compact_threshold_percent = ' + percent + '\n'),
        };
      },
      list(method, probe, final): Json {
        const bad = probe ? undefined : fault;
        if (method === '_x.ai/plugins/list') return { result: { plugins: [{
          id: 'config/' + digest(plugin).slice(0, 8) + '/local-review', name: 'local-review', root: plugin,
          scope: 'config', origin: { type: 'config_path' }, trusted: true, enabled: true,
          skillCount: 1, skillNames: ['review'], agentCount: 1, agentNames: [bad === 'wrong agent' ? 'unexpected' : 'inspector'],
          hookCount: 0, hookStatus: 'none', mcpServerCount: 0, mcpStatus: 'none',
        }] } };
        if (method === '_x.ai/skills/list') return { result: { skills: bad === 'missing skill' ? [] : [{
          name: 'review', path: join(plugin, 'skills', 'review', 'SKILL.md'), scope: 'plugin', description: 'Local review',
          plugin_name: 'local-review', plugin_root: plugin, enabled: true,
        }] } };
        if (method === '_x.ai/hooks/list') return { result: { projectTrusted: true, hooks: [{
          name: 'user:post_tool_use[0].hooks[0]', sourceDir: profile, command: hook, matcher: null, url: null,
          event: 'post_tool_use', handlerType: 'command', disabled: bad === 'disabled', pinned: false,
        }] } };
        return { ...(bad === 'partial' && { error: 'private' }), result: { sessionMcpResolved: bad !== 'unresolved', servers: [
          { name: 'local-server', source: 'local', command: bad === 'wrong command' ? hook : command,
            type: 'stdio', session: { enabled: true, status: 'ready' } },
          ...(bad === 'extra server' && final ? [{ name: 'unexpected' }] : []),
        ] } };
      },
    },
    ...(fault === 'changed' && { beforeInput() { appendFileSync(hook, ' '); } }),
  };
  return trial;
}

function inventory(
  domain: 'plugins' | 'skills' | 'hooks' | 'mcp', phase: 'discover' | 'open' | 'send',
  claims: Record<string, Json>, trial = fixture(), echoSession = true,
) {
  const sources = trial.sources!;
  const list = sources.list;
  sources.list = (method, probe, final, sessionId): Json => {
    const reply = list(method, probe, final, sessionId);
    if (method !== '_x.ai/' + domain + '/list' || phase !== (probe ? 'discover' : final ? 'send' : 'open')) return reply;
    assert.ok(reply && typeof reply === 'object' && !Array.isArray(reply));
    assert.ok(reply.result && typeof reply.result === 'object' && !Array.isArray(reply.result));
    return { result: { ...reply.result, ...(echoSession && { sessionId }), ...claims } };
  };
  return trial;
}

export function testControlledSources(discover: Run<Discover>, prepare: Run<Prepare>, dispatch: Run<Dispatch>) {
  test('private native sources require explicit discovery consent and closed, unambiguous identities', () => {
    for (const value of [{}, { ...nativeSources, allowDiscoveryAndTrial: false }, { ...nativeSources, path: 'unsafe' },
      { ...nativeSources, stdio: { ...nativeSources.stdio, args: [] } },
      { ...nativeSources, plugin: { ...nativeSources.plugin, name: '../other' } },
      { ...nativeSources, plugin: { ...nativeSources.plugin, agents: [...nativeSources.plugin.agents, ...nativeSources.plugin.agents] } },
    ]) assert.throws(() => snapshotGrokBuildSettings(JSON.parse(JSON.stringify({ approvedSettings: { profile: { nativeSources: value } } }))));
  });

  test('private native sources check both routes and expose only registered delivery', async t => {
    for (const apiKey of [false, true]) {
      const { result, peer } = await dispatch(t, fixture(undefined, apiKey), true);
      assert.equal(result.observations.filter(fact => fact.kind === 'sent' && fact.field === 'nativeSources').length, 1);
      assert.doesNotMatch(JSON.stringify(result), /approved-sources|after-tool|local-review|inspector|local-server/u);
      for (const name of ['plugins', 'skills', 'hooks', 'mcp']) {
        assert.equal(peer.received.filter(row => row.method === '_x.ai/' + name + '/list').length, 3);
      }
    }
  });

  test('private native sources refuse unapproved files and settings before the first probe', async t => {
    for (const fault of ['extra file', 'link', 'args', 'ambient'] as const) {
      const { discovery, probes, instance } = await discover(t, fixture(fault));
      assert.equal(discovery.kind, 'unavailable', fault);
      assert.deepEqual(probes(), []);
      await instance.dispose();
    }
  });

  test('private native sources reject missing, disabled, partial and substituted registries', async t => {
    for (const fault of ['wrong agent', 'missing skill', 'disabled', 'wrong command', 'unresolved', 'partial'] as const) {
      const { open, instance, receipt, peer } = await prepare(t, fixture(fault));
      await assert.rejects(open);
      await instance.dispose();
      assert.equal(receipt().send, 'refused', fault);
      assert.equal(peer.received.some(row => row.method === 'session/prompt'), false);
    }
    for (const fault of ['changed', 'extra server'] as const) await dispatch(t, fixture(fault), false);
  });

  test('private native sources reject a truncated discovery and conflicting Trial workspace before input', async t => {
    const probe = await discover(t, inventory('plugins', 'discover', { truncated: true }));
    await probe.instance.dispose();
    assert.equal(probe.discovery.kind, 'unavailable');
    const trial = await prepare(t, inventory('skills', 'open', { _meta: { header: { workspaceRoot: '/elsewhere' } } }));
    await assert.rejects(trial.open);
    await trial.instance.dispose();
    assert.equal(trial.receipt().refusal?.field, 'nativeSources');
    assert.equal(trial.peer.received.some(frame => frame.method === 'session/prompt'), false);
  });

  for (const [domain, claims, reason] of [
    ['plugins', { truncated: true }, 'incomplete'], ['skills', { nextCursor: 'more' }, 'incomplete'],
    ['hooks', { _meta: { sessionId: 'foreign' } }, 'mismatch'], ['mcp', { _meta: { hasMore: true } }, 'incomplete'],
    ['plugins', { withheld: true }, 'incomplete'], ['skills', { incomplete: true }, 'incomplete'],
    ['hooks', { complete: false }, 'incomplete'], ['hooks', { partial: true }, 'incomplete'],
    ['mcp', { 'x.ai/sessionDetail': { currentWorkingDirectory: '/other' } }, 'mismatch'],
  ] as const) {
    test('private native sources refuse a bad final ' + domain + ' list with ' + Object.keys(claims)[0], async t => {
      const { result, peer } = await dispatch(t, inventory(domain, 'send', claims), false);
      assert.equal(result.refusal?.code, reason);
      assert.equal(peer.received.filter(frame => frame.method === '_x.ai/' + domain + '/list').length, 3);
      assert.equal(peer.received.some(frame => frame.method === 'session/prompt'), false);
    });
  }

  const conflicts: [Parameters<typeof inventory>[0], Record<string, Json>][] = [
    ['hooks', { runningPromptId: 'other' }], ['plugins', { turnIndex: 1 }],
    ['mcp', { context: { toolCallCount: 1 } }], ['skills', { heldPrompts: ['other'] }],
    ['hooks', { permissionMode: 'auto' }], ['plugins', { currentModelId: 'other' }],
    ['skills', { reasoningEffort: 'high' }],
  ];
  for (const [domain, header] of conflicts) {
    test('private native sources reject contradictory ' + domain + ' session header ' + Object.keys(header)[0], async t => {
      const trial = inventory(domain, 'send', { _meta: header });
      trial.preferences = { ...trial.preferences, permissionMode: 'default' };
      const { result, peer } = await dispatch(t, trial, false);
      assert.equal(result.refusal?.code, 'mismatch');
      assert.equal(peer.received.some(frame => frame.method === 'session/prompt'), false);
      const field = 'currentModelId' in header ? 'model' : 'reasoningEffort' in header ? 'effort' : undefined;
      if (field) {
        assert.equal(result.fields.find(row => row.field === field)?.outcome, 'mismatch');
        assert.ok(result.observations.some(fact => fact.kind === 'conflict' && fact.field === field
          && fact.source === '_x.ai/' + domain + '/list' && fact.timing === 'before_input'));
      }
    });
  }

  test('a scoped list contradicting an approved threshold survives receipt replay on the key route', async t => {
    const trial = inventory('mcp', 'send', { header: { context: { autoCompactThresholdPercent: 70 } } }, fixture(undefined, true, 65));
    const { result } = await dispatch(t, trial, false);
    assert.equal(result.fields.find(row => row.field === 'autoCompactThresholdPercent')?.outcome, 'mismatch');
    assert.ok(result.observations.some(fact => fact.kind === 'conflict' && fact.field === 'autoCompactThresholdPercent'
      && fact.source === '_x.ai/mcp/list' && fact.timing === 'before_input'));
  });

  test('a session-scoped registry rejects activity even without an echoed session ID', async t => {
    const trial = inventory('hooks', 'discover', { header: { runningPromptId: 'other' } }, fixture(), false);
    const probe = await discover(t, trial);
    await probe.instance.dispose();
    assert.equal(probe.discovery.kind, 'unavailable');
  });

  test('private native sources accept a final page with unrelated additive metadata', async t => {
    await dispatch(t, inventory('skills', 'send', {
      complete: true, truncated: false, hasMore: false, nextCursor: null, _meta: { vendor: { cwd: '/unrelated' } },
    }), true);
  });
}
