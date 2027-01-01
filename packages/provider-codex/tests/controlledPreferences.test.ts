// ------------------------------------------------------------------------------------------------
//                controlledPreferences.test.ts - Eligible Codex preferences, omissions and missing evidence
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCodexControlReceipt } from '../src/index.js';
import { controls, pair } from './support/controlledPeer.js';

for (const webSearch of ['disabled', 'cached', 'indexed', 'live'] as const) {
  test(`native ${webSearch} search and explicit tool bits are sent once without claiming resolved use`, async (t) => {
    const { execute, peer } = await controls(t);
    const imageGeneration = webSearch === 'cached';
    const { receipt } = await execute({ ...pair, webSearch, imageGeneration });
    assert.deepEqual(peer.writes('thread/start')[0]?.params?.config, {
      web_search: webSearch, 'features.image_generation': imageGeneration,
    });
    assert.equal(peer.writes('turn/start').length, 1);
    assert.equal(peer.writes('turn/start')[0]?.params?.config, undefined);
    for (const method of ['config/value/write', 'config/batchWrite']) {
      assert.equal(peer.writes(method).length, 0);
    }
    // The ordinary close restores the opening effort. No preference is repeated or persisted.
    for (const { params } of peer.writes('thread/settings/update')) {
      assert.deepEqual(params, { threadId: receipt.ids.sessionId, effort: 'medium' });
    }
    for (const field of ['webSearch', 'imageGeneration']) {
      assert.equal(receipt.fields.find((entry) => entry.field === field)?.outcome, 'unavailable');
      assert.equal(receipt.observations.filter((row) => row.kind === 'sent' && row.field === field).length, 1);
    }
    assert.deepEqual(parseCodexControlReceipt(receipt), receipt);
  });
}

test('policy removes denied mode and bit values before any opening', async (t) => {
  const { choose, controller, peer } = await controls(t, { reads: {
    'configRequirements/read': () => ({ result: { requirements: {
      allowedWebSearchModes: ['disabled'], featureRequirements: { image_generation: false },
    } } }),
  } });
  const input = await choose();
  const { menu } = input.discovery;
  assert.deepEqual(menu.webSearchModes, ['disabled']);
  assert.deepEqual(menu.features.imageGeneration, [false]);
  for (const choice of [{ webSearch: 'live' }, { imageGeneration: true }] as const) {
    assert.equal(controller.prepare({ ...input, selection: { ...pair, ...choice } }).kind, 'rejected');
  }
  assert.equal(peer.writes('thread/start').length, 0);
});

test('filtered feature names and provider capabilities cannot establish a tool inventory', async (t) => {
  const { choose, controller, peer } = await controls(t, { reads: {
    'experimentalFeature/list': () => ({ result: { data: [
      { name: 'shell_tool', stage: 'hidden', enabled: true, defaultEnabled: true },
      { name: 'image_generation', stage: 'stable', enabled: true, defaultEnabled: true },
    ], nextCursor: null } }),
    'modelProvider/capabilities/read': () => ({ result: { imageGeneration: false, webSearch: false } }),
  } });
  const input = await choose();
  assert.deepEqual(Object.keys(input.discovery.menu.features), []);
  for (const choice of [{ webSearch: 'cached' }, { imageGeneration: true }, { viewImage: true }, { shellTool: false }] as const) {
    assert.equal(controller.prepare({ ...input, selection: { ...pair, ...choice } }).kind, 'rejected');
  }
  assert.equal(peer.writes('thread/start').length, 0);
});

test('unqualified model and mode preferences have explicit exclusions and cannot be demanded', async (t) => {
  const { choose, controller, peer } = await controls(t);
  const input = await choose();
  for (const field of ['summary', 'verbosity', 'updatePlan', 'requestUserInput', 'shellTool', 'viewImage'] as const) {
    assert.ok(input.discovery.menu.exclusions.some((row) => row.field === field));
  }
  for (const choice of [
    { summary: 'concise' }, { verbosity: 'high' }, { updatePlan: false }, { shellTool: false }, { viewImage: true },
    { updatePlan: true, collaboration: 'plan', reasoningEffort: 'medium' },
    { requestUserInput: true, collaboration: 'default' },
  ] as const) {
    assert.equal(controller.prepare({ ...input, selection: { ...pair, ...choice } }).kind, 'rejected');
  }
  for (const field of ['webSearch', 'imageGeneration'] as const) {
    const selection = { ...pair, webSearch: 'cached', imageGeneration: true } as const;
    const prepared = controller.prepare({ ...input, selection, requireBeforeInput: [field] });
    assert.equal(prepared.kind, 'rejected');
    assert.equal(prepared.reason.field, field);
  }
  assert.equal(peer.writes('thread/start').length, 0);
});

test('reject raw resets, collisions and unsupported delegation or compaction approximations', async (t) => {
  const { choose, controller, peer } = await controls(t);
  const input = await choose();
  for (const choice of [
    { webSearch: null }, { shellTool: null }, { viewImage: 'false' }, { webSearch: true },
    { 'tools.web_search': true }, { 'features.shell_tool': false, shellTool: true },
    { config: { features: { shell_tool: true }, 'features.shell_tool': false } },
    { 'features.multi_agent_v2': true, 'agents.enabled': false },
    { model_post_turn_compact_threshold_percent: 0 }, { developer_instructions: 'raw' },
  ]) {
    const selection = JSON.parse(JSON.stringify({ ...pair, ...choice }));
    assert.equal(controller.prepare({ ...input, selection }).kind, 'rejected', JSON.stringify(choice));
  }
  assert.equal(peer.writes('thread/start').length, 0);
  assert.equal(peer.writes('turn/start').length, 0);
});
