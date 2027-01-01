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
    list(method: string, probe: boolean, final: boolean): Json;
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

function fixture(fault?: Fault, apiKey = false) {
  let plugin = '';
  let profile = '';
  let hook = '';
  let command = '';
  const trial: UpdateTrial & SourceTest = {
    apiKey, reserved: apiKey, preferences: { nativeSources: 'registered' },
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
          approvedSettings: { profile: { nativeSources } },
          profileText: '[plugins]\npaths = ["' + plugin + '"]\n[[hooks.PostToolUse]]\n[[hooks.PostToolUse.hooks]]\n'
            + 'type = "command"\ncommand = "' + hook + '"\n[mcp_servers.local-server]\ncommand = "' + command + '"\n'
            + (fault === 'args' ? 'args = ["unapproved"]\n' : ''),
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
}
