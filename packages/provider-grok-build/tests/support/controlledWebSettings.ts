// ------------------------------------------------------------------------------------------------
//                controlledWebSettings.ts - Private web policy, exact TOML and approved Trial delivery
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { GrokBuildControlSelection } from '../../src/index.js';
import type { Discover, Dispatch, Prepare, UpdateTrial } from './controlledUpdatePolicy.js';

const preferences = { webSettings: 'registered' } as const;
const allow = {
  preferences,
  approvedSettings: { profile: { webSettings: {
    webFetch: true, searchAllowedDomains: ['docs.example', 'shop.example'],
    fetchAllowedDomains: ['a.example', 'b.example', 'c.example', 'd.example', 'e.example'],
  } } },
  profileText: [
    '# private profile', '[features]', 'web_fetch = true', '[toolset.web_search]',
    'allowed_domains = ["docs.example", "shop.example"]', '[toolset.web_fetch]',
    'allowed_domains = ["a.example", "b.example", "c.example", "d.example", "e.example"]', '',
  ].join('\n'),
} as const satisfies UpdateTrial;
const exclude = {
  preferences,
  approvedSettings: { profile: { webSettings: { webFetch: false, searchExcludedDomains: ['blocked.example'] } } },
  profileText: '[features]\nweb_fetch = false\n[toolset.web_search]\nexcluded_domains = ["blocked.example"]\n',
} as const satisfies UpdateTrial;
const fetchOnly = {
  preferences,
  approvedSettings: { profile: { webSettings: { fetchAllowedDomains: ['docs.example'] } } },
  profileText: '[toolset.web_fetch]\nallowed_domains = ["docs.example"]\n',
} as const satisfies UpdateTrial;
const searchOff = {
  preferences,
  approvedSettings: { profile: { webSettings: {
    disableWebSearch: true, webFetch: true, fetchAllowedDomains: ['docs.example'],
  } } },
  profileText: 'disable_web_search = true\n[features]\nweb_fetch = true\n' + fetchOnly.profileText,
} as const satisfies UpdateTrial;
const searchOn = {
  preferences,
  approvedSettings: { profile: { webSettings: { disableWebSearch: false, ...exclude.approvedSettings.profile.webSettings } } },
  profileText: 'disable_web_search = false\n' + exclude.profileText,
} as const satisfies UpdateTrial;
const sent = { kind: 'sent', field: 'webSettings', destination: 'profile.webSettings', value: 'registered', timing: 'before_input' };
const base = ['agent', '--no-leader', 'stdio'];

function assertPrivate(value: unknown) {
  const json = JSON.stringify(value);
  assert.doesNotMatch(json, /\.example|allowed_domains|excluded_domains|AllowedDomains|ExcludedDomains|webFetch/u);
  assert.doesNotMatch(json, /disable_web_search|"disableWebSearch":(?:true|false)/u);
}

export function testControlledWebSettings(
  discover: Discover, prepare: Prepare, dispatch: Dispatch, selection: GrokBuildControlSelection,
) {
  for (const apiKey of [true, false]) {
    const route = apiKey ? 'api-key' : 'harness-login';
    test(route + ' binds only the registered profile marker and leaves update behavior unchanged', async t => {
      for (const trial of [allow, exclude, fetchOnly, searchOff, searchOn]) {
        const { result, probes, peer } = await dispatch(t, { ...trial, apiKey, reserved: apiKey }, true);
        assert.equal(result.runtime?.route, route);
        assert.equal(result.schemaRevision, 5);
        assert.deepEqual(probes(), [['--version'], ['--help'], ['agent', '--help']]);
        assert.deepEqual(peer.launches.map(run => run.args), [base, base]);
        for (const run of peer.launches) {
          assert.equal(readFileSync(join(run.env.GROK_HOME!, 'config.toml'), 'utf8'), trial.profileText);
        }
        const field = result.fields.find(row => row.field === 'webSettings');
        assert.equal(field?.selected, 'registered');
        assert.equal(field?.outcome, 'unavailable');
        assert.equal(result.fields.find(row => row.field === 'disableWebSearch')?.selected, undefined);
        assert.deepEqual(result.observations.filter(fact => 'field' in fact && fact.field === 'webSettings'), [sent]);
        assertPrivate([result, peer.received]);
      }
      const omitted = await dispatch(t, { apiKey }, true);
      assert.equal(omitted.result.fields.find(row => row.field === 'webSettings')?.selected, undefined);
      assert.ok(!omitted.result.observations.some(fact => 'field' in fact && fact.field === 'webSettings'));
      assert.equal(existsSync(join(omitted.peer.launches[0]!.env.GROK_HOME!, 'config.toml')), false);
    });

    test(route + ' requires the exact approved root disable_web_search boolean before any probe', async t => {
      for (const [approvedSettings, profileText] of [
        [exclude.approvedSettings, searchOn.profileText],
        [searchOn.approvedSettings, exclude.profileText],
        [searchOn.approvedSettings, searchOn.profileText.replace('false', 'true')],
        [searchOn.approvedSettings, searchOn.profileText.replace('false', '"false"')],
        [searchOff.approvedSettings, searchOff.profileText.replace('true', 'false')],
        [searchOff.approvedSettings, searchOff.profileText.replace('disable_web_search = true\n[features]', '[features]\ndisable_web_search = true')],
      ] as const) {
        const { discovery, profile, probes, instance, peer } = await discover(t, { apiKey, approvedSettings, profileText });
        assert.equal(discovery.kind, 'unavailable');
        assertPrivate(discovery);
        assert.equal(await instance.dispose(), undefined);
        assert.deepEqual(probes(), []);
        assert.equal(peer.launches.length, 0);
        assert.equal(readFileSync(profile, 'utf8'), profileText);
      }
      const prepared = await prepare(t, { ...searchOn, apiKey });
      const changed = searchOn.profileText.replace('false', 'true');
      writeFileSync(prepared.profile, changed);
      await assert.rejects(prepared.open);
      assert.equal(await prepared.instance.dispose(), undefined);
      assert.equal(prepared.peer.launches.length, 1);
      assert.equal(prepared.receipt().send, 'refused');
      assertPrivate([prepared.launch.proposal, prepared.receipt()]);
      assert.equal(readFileSync(prepared.profile, 'utf8'), changed);
    });

    test(route + ' refuses adding or dropping the registration, conflicting options and demands for enforcement', async t => {
      for (const trial of [allow, searchOff, undefined]) {
        const registered = trial !== undefined;
        const { discovery, provider, sessionId, instance, peer } = await discover(t, { apiKey, ...trial });
        assert.equal(discovery.kind, 'available');
        assert.equal(Object.hasOwn(discovery.menu, 'webSettings'), registered);
        assert.equal(discovery.menu.webSettings, registered ? 'registered' : undefined);
        assertPrivate(discovery);
        const input = { discovery, sessionId, expiresAtMs: Date.now() + 30_000 };
        const invalid = registered ? [
          {}, { webSettings: true }, { webSettings: trial.approvedSettings.profile.webSettings },
          { ...preferences, disableWebSearch: true }, { ...preferences, disallowedTools: ['grep', 'web_search'] },
          { ...preferences, disallowedTools: ['web_fetch'] }, { ...preferences, denyRules: ['WebSearch'] },
          { ...preferences, denyRules: ['Read', 'WebFetch'] },
        ] : [preferences];
        for (const extra of invalid) {
          const denied = provider.prepare({ ...input, selection: JSON.parse(JSON.stringify({ ...selection, ...extra })) });
          assert.equal(denied.kind, 'rejected', JSON.stringify(extra));
          assert.equal(denied.receipt.send, 'refused');
          assertPrivate(denied.receipt);
        }
        const requested = registered ? { ...selection, ...preferences } : selection;
        const unavailable = provider.prepare({ ...input, selection: requested, requireBeforeInput: ['webSettings'] });
        assert.equal(unavailable.kind, 'rejected');
        assert.equal(await instance.dispose(), undefined);
        assert.equal(peer.launches.length, 1);
        assert.equal(peer.received.some(frame => frame.method === 'session/prompt'), false);
      }
    });
  }

  test('web discovery refuses missing or divergent profile keys without creating or replacing files', async t => {
    const { approvedSettings, profileText } = allow;
    for (const trial of [
      { approvedSettings },
      { approvedSettings: { profile: { ...approvedSettings.profile, autoCompactThresholdPercent: 65 } } },
      ...[
        profileText.replace('true', 'false'), profileText.replace('web_fetch = true', 'web_fetch = "true"'),
        profileText.replace('docs.example', 'other.example'), profileText.replace('a.example', 'other.example'),
        profileText.replace('allowed_domains', 'excluded_domains'), profileText.replace('[toolset.web_fetch]', '[web_fetch]'),
        profileText + '[other]\nunapproved = true\n',
      ].map(text => ({ approvedSettings, profileText: text })),
    ] satisfies UpdateTrial[]) {
      const { discovery, profile, probes, instance, peer } = await discover(t, trial);
      assert.equal(discovery.kind, 'unavailable');
      assertPrivate(discovery);
      assert.equal(await instance.dispose(), undefined);
      assert.deepEqual(probes(), []);
      assert.equal(peer.launches.length, 0);
      if ('profileText' in trial) assert.equal(readFileSync(profile, 'utf8'), trial.profileText);
      else assert.equal(existsSync(profile), false);
    }
  });

  test('a replacement after approval or an edit before dispatch blocks input and preserves the host profile', async t => {
    const prepared = await prepare(t, allow);
    assertPrivate(prepared.launch.proposal);
    writeFileSync(prepared.profile, exclude.profileText);
    await assert.rejects(prepared.open);
    assert.equal(await prepared.instance.dispose(), undefined);
    assert.equal(prepared.receipt().send, 'refused');
    assert.equal(prepared.peer.launches.length, 1);
    assert.equal(prepared.peer.received.some(frame => frame.method === 'session/prompt'), false);
    assert.equal(readFileSync(prepared.profile, 'utf8'), exclude.profileText);
    const beforeInput = t.mock.fn((profile: string) => appendFileSync(profile, '# changed\n'));
    const changed = await dispatch(t, { ...exclude, apiKey: true, beforeInput }, false);
    assert.equal(beforeInput.mock.callCount(), 1);
    assert.deepEqual(changed.result.observations.filter(fact => 'field' in fact && fact.field === 'webSettings'), [sent]);
    assertPrivate(changed.result);
  });
}
