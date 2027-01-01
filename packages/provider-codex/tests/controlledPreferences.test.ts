// ------------------------------------------------------------------------------------------------
//                controlledPreferences.test.ts - Eligible Codex preferences, omissions and missing evidence
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCodexControlReceipt } from '../src/index.js';
import { controls, model, pair, secondModel, settings } from './support/controlledPeer.js';
import { mode } from './support/turnPlanCodex.js';
import { verificationAccount } from './support/verificationPeer.js';
import { submit, task } from './support/verifiedSession.js';

function catalog(changes: Record<string, unknown> = {}) {
  return JSON.stringify({ models: [{
    slug: pair.model, visibility: 'list', supported_in_api: true, default_reasoning_level: 'medium',
    supported_reasoning_levels: model.supportedReasoningEfforts.map(row => ({ effort: row.reasoningEffort })),
    shell_type: 'unified_exec', support_verbosity: true, supports_reasoning_summary_parameter: true,
    input_modalities: ['text', 'image'], ...changes,
  }] });
}
const readModelCatalog = () => catalog();

for (const key of [false, true]) for (const webSearch of ['disabled', 'cached', 'indexed', 'live'] as const) {
  test(`${key ? 'API key' : 'ChatGPT'} native ${webSearch} search and explicit tool bits are sent once without claiming resolved use`, async (t) => {
    const { execute, peer, workingDirectory } = await controls(t, { key });
    const imageGeneration = !key && webSearch === 'cached';
    const { receipt } = await execute({ ...pair, webSearch, imageGeneration });
    assert.equal(receipt.runtime?.route, key ? 'api_key' : 'chatgpt');
    assert.equal(peer.writes('thread/start').length, 1);
    assert.deepEqual(peer.writes('thread/start')[0]?.params?.config, {
      web_search: webSearch, 'features.image_generation': imageGeneration,
    });
    assert.equal(peer.writes('turn/start').length, 1);
    const { input, ...turn } = peer.writes('turn/start')[0]!.params!;
    assert.deepEqual(input, task.parts);
    assert.deepEqual(turn, {
      cwd: workingDirectory, threadId: receipt.ids.sessionId, model: pair.model, effort: pair.reasoningEffort,
    });
    for (const method of ['config/value/write', 'config/batchWrite']) {
      assert.equal(peer.writes(method).length, 0);
    }
    // The ordinary close restores the opening effort. No preference is repeated or persisted.
    for (const { params } of peer.writes('thread/settings/update')) {
      assert.deepEqual(params, { threadId: receipt.ids.sessionId, effort: 'medium' });
    }
    for (const field of ['webSearch', 'imageGeneration']) {
      assert.equal(receipt.fields.find((entry) => entry.field === field)?.outcome, field === 'webSearch' ? 'unavailable' : 'matched');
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

test('the picker alone permits explicit summary and shell disablement but cannot qualify positive model claims', async t => {
  const { choose, controller, peer } = await controls(t);
  const input = await choose();
  const preferences = input.discovery.menu.models.find(row => row.model === pair.model)?.preferences;
  assert.deepEqual(preferences?.summary, ['none']);
  assert.deepEqual(preferences?.verbosity, []);
  assert.deepEqual(preferences?.shellTool, [false]);
  assert.deepEqual(preferences?.viewImage, [false, true]);
  for (const choice of [
    { summary: 'concise' }, { summary: 'auto' }, { verbosity: 'high' }, { shellTool: true },
    { updatePlan: true, collaboration: 'plan', reasoningEffort: 'medium' },
    { requestUserInput: true, collaboration: 'default' },
  ] as const) {
    assert.equal(controller.prepare({ ...input, selection: { ...pair, ...choice } }).kind, 'rejected');
  }
  assert.equal(peer.writes('thread/start').length, 0);
});

test('reject raw resets, collisions and unsupported delegation or compaction approximations', async (t) => {
  const { choose, controller, peer } = await controls(t);
  const input = await choose();
  for (const choice of [
    { summary: null }, { summary: 'short' }, { verbosity: false }, { verbosity: 'default' },
    { webSearch: null }, { shellTool: null }, { viewImage: 'false' }, { webSearch: true },
    { updatePlan: 'false' }, { requestUserInput: 1 }, { imageGeneration: null },
    { model_reasoning_summary: 'none' }, { model_verbosity: 'low', verbosity: 'high' },
    { 'features.view_image': true, viewImage: false }, { 'tools.update_plan.enabled': true },
    { 'features.default_mode_request_user_input': true }, { 'tools.experimental_request_user_input.enabled': false },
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

// ------------------------------------------------------------------------------------------------
//                Preferences on the approved opening and its primary turn
// ------------------------------------------------------------------------------------------------

const examples = [
  { collaboration: 'default', summary: 'none', verbosity: 'low', enabled: false },
  { collaboration: 'default', summary: 'auto', verbosity: 'medium', enabled: true },
  { collaboration: 'plan', summary: 'concise', verbosity: 'high', enabled: true },
  { collaboration: 'plan', summary: 'detailed', verbosity: 'medium', enabled: false },
] as const;

for (const key of [false, true]) {
  const route = key ? 'api_key' : 'chatgpt';

  for (const { collaboration, summary, verbosity, enabled } of examples) {
    test(`${route} keeps ${summary} summary on the exact ${collaboration} turn and config on the opening`, async t => {
      const effort = collaboration === 'plan' ? 'medium' : pair.reasoningEffort;
      const collaborationMode = mode(collaboration, pair.model, effort);
      const { execute, peer, workingDirectory } = await controls(t, {
        key, readModelCatalog, defaultQuestions: collaboration === 'default',
        turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, { effort, collaborationMode, summary })] }),
      });
      const updatePlan = collaboration === 'default' && enabled;
      const imageGeneration = !key && enabled;
      const choices = {
        summary, verbosity, webSearch: 'disabled', shellTool: enabled, viewImage: enabled, imageGeneration,
        updatePlan, requestUserInput: enabled,
      } as const;
      const selection = { ...pair, reasoningEffort: effort, collaboration, ...choices };
      const flags = ['shellTool', 'viewImage', 'imageGeneration'] as const;
      const { receipt, launch } = await execute(selection, flags);
      assert.deepEqual(launch.proposal.selection, selection);
      assert.equal(launch.interactionMode, collaboration);
      assert.equal(receipt.runtime?.route, route);
      assert.equal(peer.writes('thread/start').length, 1);
      const { serviceName, historyMode, ...opening } = peer.writes('thread/start')[0]!.params!;
      assert.equal(typeof serviceName, 'string');
      assert.equal(historyMode, key ? 'legacy' : undefined);
      assert.deepEqual(opening, {
        model: pair.model, cwd: workingDirectory, config: {
          model_verbosity: verbosity, web_search: 'disabled', 'features.shell_tool': enabled,
          'features.view_image': enabled, 'features.image_generation': imageGeneration,
          'tools.update_plan.enabled': updatePlan, 'tools.experimental_request_user_input.enabled': enabled,
        },
      });
      assert.deepEqual(peer.writes('turn/start').map(row => row.params), [{
        threadId: receipt.ids.sessionId, input: task.parts, cwd: workingDirectory,
        model: pair.model, effort, summary, collaborationMode,
      }]);
      assert.equal(receipt.terminal, 'completed');
      assert.equal(receipt.cleanup, 'confirmed');
      assert.equal(receipt.invalidation, undefined);
      const scoped = peer.writes('experimentalFeature/list').filter(row => row.params?.threadId != null);
      assert.ok(scoped.length >= 2);
      assert.ok(scoped.every(row => row.params?.threadId === receipt.ids.sessionId));
      for (const field of ['model', 'reasoningEffort', 'collaboration', 'summary', ...flags]) {
        assert.equal(receipt.fields.find(row => row.field === field)?.outcome, 'matched', field);
      }
      for (const [field, choice] of Object.entries(choices)) {
        if (['verbosity', 'webSearch', 'updatePlan', 'requestUserInput'].includes(field)) {
          assert.equal(receipt.fields.find(row => row.field === field)?.outcome, 'unavailable', field);
        }
        assert.deepEqual(receipt.observations.flatMap(row => row.kind === 'sent' && row.field === field ? [row.value] : []), [choice]);
      }
      assert.deepEqual(parseCodexControlReceipt(JSON.parse(JSON.stringify(receipt))), receipt);
      assert.doesNotMatch(JSON.stringify([receipt, launch.configuration]), /Continue\.|sk-synthetic|private-revision|workspace-one/u);
      for (const method of ['config/value/write', 'config/batchWrite']) assert.equal(peer.writes(method).length, 0);
    });
  }

  test(`${route} keeps shell, viewer and generation flags independent of omitted preferences`, async t => {
    const { execute, peer } = await controls(t, { key, readModelCatalog });
    const { receipt } = await execute({ ...pair, shellTool: true, viewImage: false });
    assert.deepEqual(peer.writes('thread/start')[0]?.params?.config, {
      'features.shell_tool': true, 'features.view_image': false,
    });
    assert.equal(Object.hasOwn(peer.writes('turn/start')[0]!.params!, 'summary'), false);
    const reports = receipt.observations.flatMap(row =>
      row.kind === 'reported' && row.source === 'experimentalFeature/list' ? [[row.field, row.value, row.timing]] : []);
    assert.deepEqual(reports, [['shellTool', true, 'before_input'], ['viewImage', false, 'before_input']]);
    assert.equal(receipt.observations.some(row => row.kind === 'used'), false);
  });

  test(`${route} refuses pre-input proof of a preference before consulting consent or writing a thread`, async t => {
    const { choose, controller, host, peer } = await controls(t, { key, readModelCatalog });
    let approvals = 0;
    host.readApproval = () => { approvals++; return null; };
    const input = await choose({
      ...pair, summary: 'concise', verbosity: 'high', webSearch: 'disabled', updatePlan: false, requestUserInput: false,
    });
    for (const field of ['summary', 'verbosity', 'webSearch', 'updatePlan', 'requestUserInput'] as const) {
      const result = controller.prepare({ ...input, requireBeforeInput: [field] });
      assert.equal(result.kind, 'rejected');
      assert.deepEqual([result.reason.code, result.reason.phase, result.reason.field], ['unsupported', 'prepare', field]);
      assert.equal(result.receipt.send, 'refused');
    }
    for (const field of ['shellTool', 'viewImage', 'imageGeneration'] as const) {
      const result = controller.prepare({ ...input, requireBeforeInput: [field] });
      assert.equal(result.kind, 'rejected');
      assert.equal(result.reason.field, field);
    }
    assert.equal(approvals, 0);
    assert.equal(peer.writes('thread/start').length, 0);
    assert.equal(peer.writes('turn/start').length, 0);
  });

  test(`${route} rechecks managed preference policy on the session process before opening`, async t => {
    const { approve, adapter, peer } = await controls(t, { key, reads: {
      'configRequirements/read': ({ purpose }) => ({ result: {
        requirements: purpose === 'session' ? { allowedWebSearchModes: ['disabled'] } : null,
      } }),
    } });
    const { launch, input } = await approve({ ...pair, webSearch: 'cached' });
    await assert.rejects(async () => adapter.createSession(input));
    assert.equal(launch.receipt().send, 'refused');
    assert.equal(peer.writes('thread/start').length, 0);
    assert.equal(peer.writes('turn/start').length, 0);
  });

  for (const change of ['consent', 'authority']) {
    test(`${route} blocks changed ${change} after opening without recording a turn preference`, async t => {
      const { approve, adapter, peer, approvals, host } = await controls(t, { key, readModelCatalog });
      const { launch, input } = await approve({ ...pair, summary: 'auto', webSearch: 'disabled', imageGeneration: false });
      const session = await adapter.createSession(input);
      let callbacks = 0;
      await assert.rejects(submit(session, { onProviderExecutionStarted() {
        callbacks++;
        if (change === 'consent') approvals.clear();
        else host.authority = 'new-revision';
      } }));
      await session.close({ reason: 'other' });
      assert.equal(callbacks, 1);
      assert.equal(peer.writes('thread/start').length, 1);
      assert.equal(peer.writes('turn/start').length, 0);
      const receipt = parseCodexControlReceipt(launch.receipt());
      assert.equal(receipt.send, 'refused');
      assert.equal(receipt.observations.some(row => row.kind === 'sent' && row.destination.startsWith('turn/start.')), false);
    });
  }

  test(`${route} omits all preference writes and root flag reads even with fully qualified defaults`, async t => {
    const { execute, peer } = await controls(t, { key, readModelCatalog, defaultQuestions: true });
    const { receipt } = await execute();
    assert.equal(Object.hasOwn(peer.writes('thread/start')[0]!.params!, 'config'), false);
    assert.equal(Object.hasOwn(peer.writes('turn/start')[0]!.params!, 'summary'), false);
    assert.equal(peer.writes('experimentalFeature/list').some(row => row.params?.threadId != null), false);
    assert.deepEqual(receipt.observations.flatMap(row => row.kind === 'sent' ? [row.destination] : []),
      ['thread/start.model', 'turn/start.model', 'turn/start.effort']);
  });
}

// ------------------------------------------------------------------------------------------------
//                Model, account and mode eligibility must remain current
// ------------------------------------------------------------------------------------------------

for (const key of [false, true]) {
  const route = key ? 'api_key' : 'chatgpt';

  test(`${route} matches private model evidence to the dispatch row and keeps unqualified defaults separate`, async t => {
    const scopes: unknown[] = [];
    const { choose, controller, peer, workingDirectory } = await controls(t, {
      key, defaultQuestions: false,
      readModelCatalog(scope) {
        scopes.push(scope);
        return catalog({ base_instructions: 'private-instructions' });
      },
    });
    const input = await choose();
    const { menu } = input.discovery;
    const offered = menu.models.find(row => row.model === pair.model)?.preferences;
    const other = menu.models.find(row => row.model === secondModel.model)?.preferences;
    assert.ok(offered);
    assert.ok(offered.summary.includes('detailed'));
    assert.ok(offered.verbosity.includes('medium'));
    assert.deepEqual(offered.shellTool, [false, true]);
    assert.deepEqual(offered.imageGeneration, key ? [false] : [false, true]);
    assert.deepEqual(other?.summary, ['none']);
    assert.deepEqual(other?.verbosity, []);
    assert.deepEqual(other?.shellTool, [false]);
    assert.deepEqual(menu.tools?.default.requestUserInput, [false]);
    assert.deepEqual(menu.tools?.plan.requestUserInput, [false, true]);
    assert.deepEqual(menu.tools?.plan.updatePlan, [false]);
    assert.deepEqual(menu.tools?.default.updatePlan, [false, true]);
    assert.ok(scopes.length > 0);
    for (const scope of scopes) assert.deepEqual(scope, {
      instanceId: 'controlled-codex', workingDirectory, version: '1.234.5', route,
    });
    assert.doesNotMatch(JSON.stringify(input.discovery), /private-instructions|supported_reasoning_levels|unified_exec/u);
    const unsupportedModel = { model: secondModel.model, reasoningEffort: 'medium' };
    for (const selection of [
      { ...unsupportedModel, summary: 'concise' }, { ...unsupportedModel, verbosity: 'high' },
      { ...unsupportedModel, shellTool: true }, { ...pair, collaboration: 'default', requestUserInput: true },
      { ...pair, reasoningEffort: 'medium', collaboration: 'plan', updatePlan: true },
      ...(key ? [{ ...pair, imageGeneration: true }] : []),
    ] as const) {
      const result = controller.prepare({ ...input, selection });
      assert.equal(result.kind, 'rejected', JSON.stringify(selection));
      assert.equal(result.reason.phase, 'prepare');
    }
    assert.equal(peer.writes('thread/start').length, 0);
    assert.equal(peer.writes('turn/start').length, 0);
  });

  test(`${route} sends summary none and shell false without a catalog and ignores child settings`, async t => {
    const { execute, peer } = await controls(t, { key,
      turn: ({ threadId }) => ({ afterReceipt: [settings('child', { summary: 'concise' }), settings(threadId)] }),
    });
    const { receipt } = await execute({ ...pair, summary: 'none', shellTool: false }, ['shellTool']);
    assert.deepEqual(peer.writes('thread/start')[0]?.params?.config, { 'features.shell_tool': false });
    assert.equal(peer.writes('turn/start')[0]?.params?.summary, 'none');
    assert.equal(receipt.fields.find(row => row.field === 'summary')?.outcome, 'unavailable');
    assert.equal(receipt.fields.find(row => row.field === 'shellTool')?.outcome, 'matched');
    assert.equal(receipt.invalidation, undefined);
  });

  for (const phase of ['open', 'send']) {
    test(`${route} refuses a changed raw model catalog before ${phase} even with the same public choices`, async t => {
      let raw = catalog({ base_instructions: 'private-a' });
      const { approve, adapter, peer } = await controls(t, { key, readModelCatalog: () => raw });
      const { launch, input } = await approve({ ...pair, summary: 'auto', verbosity: 'high' });
      const session = phase === 'send' ? await adapter.createSession(input) : undefined;
      raw = catalog({ base_instructions: 'private-b' });
      if (session) {
        await assert.rejects(submit(session));
        await session.close({ reason: 'other' });
      } else await assert.rejects(async () => adapter.createSession(input));
      assert.equal(peer.writes('thread/start').length, session ? 1 : 0);
      assert.equal(peer.writes('turn/start').length, 0);
      const receipt = parseCodexControlReceipt(launch.receipt());
      assert.equal(receipt.send, 'refused');
      assert.doesNotMatch(JSON.stringify([launch, receipt]), /private-|base_instructions/u);
    });
  }
}

test('missing or unqualified ChatGPT plans cannot enable generation on an image-capable model', async t => {
  for (const planType of ['free', 'new-unclassified-plan', null]) {
    const account = verificationAccount('user-one', 'workspace-one');
    const { choose, controller, peer } = await controls(t, { reads: {
      'account/read': () => ({ result: { ...account, account: { ...account.account, planType } } }),
    } });
    const input = await choose();
    const offered = input.discovery.menu.models.find(row => row.model === pair.model)?.preferences;
    assert.deepEqual(offered?.viewImage, [false, true]);
    assert.deepEqual(offered?.imageGeneration, [false]);
    const result = controller.prepare({ ...input, selection: { ...pair, imageGeneration: true } });
    assert.equal(result.kind, 'rejected');
    assert.equal(result.reason.field, 'imageGeneration');
    assert.equal(peer.writes('thread/start').length, 0);
  }
});

test('a downgraded plan blocks image generation before the approved thread opens', async t => {
  const account = verificationAccount('user-one', 'workspace-one');
  const { approve, adapter, peer } = await controls(t, { reads: {
    'account/read': ({ purpose }) => ({ result: {
      ...account, account: { ...account.account, planType: purpose === 'session' ? 'free' : 'plus' },
    } }),
  } });
  const { input, launch } = await approve({ ...pair, imageGeneration: true });
  await assert.rejects(async () => adapter.createSession(input));
  assert.equal(launch.receipt().send, 'refused');
  assert.equal(peer.writes('thread/start').length, 0);
  assert.equal(peer.writes('turn/start').length, 0);
});

test('a paid ChatGPT model with text-only input cannot enable image tools', async t => {
  const { choose, controller, peer } = await controls(t, { reads: {
    'model/list': () => ({ result: { data: [{ ...model, inputModalities: ['text'] }], nextCursor: null } }),
  } });
  const input = await choose();
  for (const selection of [{ ...pair, viewImage: true }, { ...pair, imageGeneration: true }]) {
    assert.equal(controller.prepare({ ...input, selection }).kind, 'rejected');
  }
  assert.equal(peer.writes('thread/start').length, 0);
});

test('a model catalog for a different effort, dispatch name, route or modalities cannot unlock preferences', async t => {
  for (const change of [
    { supported_reasoning_levels: [{ effort: 'medium' }] }, { default_reasoning_level: 'low' },
    { slug: model.id }, { visibility: 'hidden' }, { supported_in_api: false }, { input_modalities: ['text'] },
  ]) {
    const { choose, controller, peer } = await controls(t, { key: true, readModelCatalog: () => catalog(change) });
    const input = await choose();
    for (const choice of [{ summary: 'detailed' }, { verbosity: 'high' }, { shellTool: true }] as const) {
      const result = controller.prepare({ ...input, selection: { ...pair, ...choice } });
      assert.equal(result.kind, 'rejected', JSON.stringify(change));
    }
    assert.equal(peer.writes('thread/start').length, 0);
  }
});

// ------------------------------------------------------------------------------------------------
//                Conflicting reports cannot be repaired by subsequent matching data
// ------------------------------------------------------------------------------------------------

test('an attributed summary mismatch survives correction and a successful terminal', async t => {
  const { execute, peer } = await controls(t, { readModelCatalog, turn: ({ threadId }) => ({
    beforeReceipt: [settings(threadId, { summary: 'auto' })],
    afterReceipt: [settings('child', { summary: 'none' }), settings(threadId, { summary: 'none' }), settings(threadId, { summary: 'auto' })],
  }) });
  const { receipt } = await execute({ ...pair, summary: 'auto' });
  assert.equal(peer.writes('turn/start').length, 1);
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.fields.find(row => row.field === 'summary')?.outcome, 'mismatch');
  assert.deepEqual([receipt.invalidation?.field, receipt.invalidation?.code], ['summary', 'mismatch']);
  assert.deepEqual(parseCodexControlReceipt(receipt), receipt);
});

for (const phase of ['open', 'send']) {
  test(`a contradictory root shell bit at ${phase} blocks input despite an unchanged registry`, async t => {
    let drifted = phase === 'open';
    const { approve, adapter, peer } = await controls(t, { reads: {
      'experimentalFeature/list': ({ params }) => ({ result: { data: [{
        name: 'shell_tool', stage: 'stable', enabled: params.threadId == null || drifted, defaultEnabled: true,
      }], nextCursor: null } }),
    } });
    const { input, launch } = await approve({ ...pair, shellTool: false }, ['shellTool']);
    if (phase === 'open') await assert.rejects(async () => adapter.createSession(input));
    else {
      const session = await adapter.createSession(input);
      drifted = true;
      await assert.rejects(submit(session));
      await session.close({ reason: 'other' });
    }
    assert.equal(peer.writes('thread/start').length, 1);
    assert.equal(peer.writes('turn/start').length, 0);
    const receipt = parseCodexControlReceipt(launch.receipt());
    assert.equal(receipt.send, 'refused');
    assert.equal(receipt.fields.find(row => row.field === 'shellTool')?.outcome, 'mismatch');
  });
}

for (const fault of ['missing', 'different root', 'disabled']) {
  test(`Default questions require a current scoped feature report (${fault})`, async t => {
    const { approve, adapter, peer } = await controls(t, { reads: {
      'experimentalFeature/list': ({ params }) => {
        const scoped = params.threadId !== undefined;
        return { result: {
          ...(scoped && fault === 'different root' && { threadId: 'not-our-root' }), nextCursor: null,
          data: scoped && fault === 'missing' ? [] : [{
            name: 'default_mode_request_user_input', stage: 'underDevelopment', defaultEnabled: false,
            enabled: !scoped || fault !== 'disabled',
          }],
        } };
      },
    } });
    const { input, launch } = await approve({ ...pair, collaboration: 'default', requestUserInput: true });
    await assert.rejects(async () => adapter.createSession(input));
    assert.equal(peer.writes('thread/start').length, 1);
    assert.equal(peer.writes('turn/start').length, 0);
    assert.equal(parseCodexControlReceipt(launch.receipt()).send, 'refused');
  });
}
