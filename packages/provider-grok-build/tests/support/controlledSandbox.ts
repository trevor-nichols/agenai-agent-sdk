// ------------------------------------------------------------------------------------------------
//                controlledSandbox.ts - Exact Grok profile and process coverage on both ACP launches
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { GrokBuildControlSelection } from '../../src/index.js';
import type { GrokBuildControlledProviderOptions } from '../../src/node/index.js';
import type { Discover, Dispatch, Prepare } from './controlledUpdatePolicy.js';

type Sandbox = NonNullable<GrokBuildControlledProviderOptions['sandbox']>;
const verified = { process: true, tools: true };
const sandbox: Sandbox = { profile: 'strict', verify: () => verified };
const preferences = { sandboxProfile: sandbox.profile };

export function testControlledSandbox(discover: Discover, prepare: Prepare, dispatch: Dispatch, selection: GrokBuildControlSelection) {
  for (const apiKey of [true, false]) {
    const route = apiKey ? 'api-key' : 'harness-login';
    test(route + ' binds the same native sandbox to discovery and the approved Trial without claiming enforcement', async t => {
      const seen = new Set<string>();
      for (const profile of ['workspace', 'read-only', 'strict', 'minimal'] as const) {
        const grant: Sandbox = { profile, verify(scope) {
          seen.add([scope.phase, scope.pid, scope.platform, scope.profile].join('/'));
          return verified;
        } };
        const { peer, result } = await dispatch(t, {
          apiKey, sandbox: grant, preferences: { sandboxProfile: profile }, noAutoUpdate: true,
        }, true);
        const args = ['--no-auto-update', '--sandbox', profile, 'agent', '--no-leader', 'stdio'];
        assert.deepEqual(peer.launches.map(launch => launch.args), [args, args]);
        assert.ok(seen.has(['discovery', 101, process.platform, profile].join('/')));
        assert.ok(seen.has(['trial', 102, process.platform, profile].join('/')));
        assert.equal(result.fields.find(row => row.field === 'sandboxProfile')?.outcome, 'unavailable');
        assert.deepEqual(result.observations.filter(row => 'field' in row && row.field === 'sandboxProfile'),
          [{ kind: 'sent', timing: 'before_input', field: 'sandboxProfile', destination: 'launch.sandboxProfile', value: profile }]);
      }
    });
    test(route + ' requires both scopes, installed support, no warnings and exact Trial consent', async t => {
      for (const trial of [
        { planOnly: true }, { warning: true }, { sandbox: { ...sandbox, verify: () => null } },
        { sandbox: { ...sandbox, verify: () => ({ process: true, tools: false }) } },
        { sandbox: { ...sandbox, verify: () => ({ process: false, tools: true }) } },
      ]) {
        const { discovery, peer, instance } = await discover(t, { apiKey, sandbox, ...trial });
        assert.notEqual(discovery.kind, 'available');
        assert.ok(!peer.received.some(frame => frame.method === 'authenticate' || frame.method === 'session/new'));
        await instance.dispose();
      }
      const { discovery, sessionId, provider, instance } = await discover(t, { apiKey, sandbox });
      assert.equal(discovery.kind, 'available');
      assert.equal(discovery.menu.sandboxProfile, sandbox.profile);
      const input = { discovery, sessionId, expiresAtMs: Date.now() + 30_000 };
      for (const choice of [selection, { ...selection, sandboxProfile: 'minimal' as const }]) {
        assert.notEqual(provider.prepare({ ...input, selection: choice }).kind, 'ready');
      }
      assert.notEqual(provider.prepare({ ...input, selection: { ...selection, ...preferences },
        requireBeforeInput: ['sandboxProfile'] }).kind, 'ready');
      await instance.dispose();
    });
    test(route + ' refuses lost Trial proof, changed source or withdrawn tool coverage before sending input', async t => {
      const fixture = await prepare(t, { apiKey, preferences,
        sandbox: { ...sandbox, verify: scope => scope.phase === 'discovery' ? verified : null } });
      await assert.rejects(fixture.open);
      assert.equal(fixture.receipt().send, 'refused');
      await fixture.instance.dispose();
      let active = true;
      await dispatch(t, { apiKey, preferences, sandbox: { ...sandbox, verify: () => active ? verified : null },
        beforeInput() { active = false; } }, false);
      await dispatch(t, { apiKey, preferences, sandbox,
        beforeInput(profile) { writeFileSync(join(dirname(profile), 'sandbox.toml'), '[profiles]'); } }, false);
    });
  }
}
