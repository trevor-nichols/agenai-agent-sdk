// ------------------------------------------------------------------------------------------------
//                grokBuildConfigurationCatalog.test.ts - Grok settings as the installed Grok offers them
// ------------------------------------------------------------------------------------------------

import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { parseAgentTurnId, type AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

import { matchesGrokModel, probeGrokBuildPairs } from '../src/node/controls/probePairs.js';
import { grokBuildSettingReaders } from '../src/node/controls/settings.js';
import { grokBuildModelState } from '../src/node/effectiveSettings.js';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { GROK_BUILD_RECORDED_INITIALIZE, grokBuildConfigOption } from '@agen-ai/provider-grok-build/testing';

const recordedModelState = (GROK_BUILD_RECORDED_INITIALIZE().initialize as { _meta: { modelState: unknown } })._meta.modelState;
const effectiveSettings = { ...grokBuildModelState(recordedModelState), permissionModes: ['default', 'auto', 'bypassPermissions'] };

function options(catalog: AgentConfigurationCatalog, key: string) {
  const field = catalog.fields.find((candidate) => candidate.key === key);
  assert.equal(field?.fieldKind, 'single_select');
  return field.fieldKind === 'single_select' ? { current: field.currentValue, options: field.options.map((option) => [option.optionId, option.label]) } : null;
}

async function select(session: AgentProviderSession, key: string, optionId: string) {
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') return undefined;
  return session.configuration.applyConfigurationSelection({
    selection: { key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId } },
  });
}

/** Runs one turn and returns its warnings as `[code, message]`. */
async function runTurn(session: AgentProviderSession, turn: string) {
  const execution = session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId(turn) });
  const warnings: [string, string][] = [];
  for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
    if (output.kind === 'event' && output.event.type === 'runtime.warning') warnings.push([output.event.payload.code, output.event.payload.message]);
  }
  return warnings;
}

test('the catalog lists the installed Grok\'s models, its efforts for the model in effect and the modes agent stdio honors', async () => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { effectiveSettings });
  try {
    const session = await harness.createSession();
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    const catalog = await session.configuration.listConfiguration();
    assert.deepEqual(options(catalog, 'model'), {
      current: 'grok-default',
      options: [['grok-4.5', 'Grok 4.5'], ['grok-4.6', 'Grok 4.6'], ['grok-4.7', 'Grok 4.7'], ['grok-4.7-build-fast', 'Grok 4.7 Fast'], ['grok-default', 'Grok default (Grok 4.7)']],
    });
    assert.deepEqual(options(catalog, 'reasoning_effort'), {
      current: 'grok-default',
      options: [['grok-default', 'Grok default (High)'], ['high', 'High'], ['low', 'Low'], ['medium', 'Medium'], ['xhigh', 'Extra High']],
    });
    assert.deepEqual(options(catalog, 'permission_mode'), {
      current: 'grok-default',
      options: [['auto', 'Auto'], ['bypassPermissions', 'Always approve'], ['default', 'Ask'], ['grok-default', 'Grok default']],
    });
  } finally {
    await harness.cleanup();
  }
});

const SECRETS = ['hunter2-pass', 'q1w2e3r4t5', 'abcdefghijklmnop', '0123456789abcdef', '9a8b7c6d5e', '4d5e6f7a8b'];
const SIGNED_MODEL = 'grok-mirror?sig=9a8b7c6d5e';

for (const [name, modelState, expected] of [
  ['model list', {
    currentModelId: 'grok-4.7',
    availableModels: [
      { modelId: 'grok-4.7', name: 'Grok 4.7 via https://deploy:hunter2-pass@models.example.com', description: 'Routed with token=q1w2e3r4t5',
        _meta: { supportsReasoningEffort: true, reasoningEffort: 'high', reasoningEfforts: [
          { value: 'high', label: 'High', description: 'Sends Bearer abcdefghijklmnop' }, { value: 'xai-0123456789abcdef', label: 'Keyed' },
          // A signed query outside an http(s) URL, which the shared redactor leaves in place.
          { value: 'low', label: 'Low', description: 'Mirrored at cdn.example.com/m?sig=4d5e6f7a8b' },
        ] } },
      { modelId: SIGNED_MODEL, name: 'Mirror' },
    ],
  }, {
    model: [['grok-4.7', 'Grok 4.7 via [redacted-url]', 'Routed with token=[redacted]'], ['grok-default', 'Grok default (Grok 4.7 via [redacted-url])']],
    reasoning_effort: [['grok-default', 'Grok default (High)'], ['high', 'High', 'Sends Bearer [redacted]'], ['low', 'Low']],
  }],
  ['own current model', {
    currentModelId: SIGNED_MODEL,
    availableModels: [{ modelId: SIGNED_MODEL }, { modelId: 'grok-4.7', name: 'Grok 4.7' }],
  }, {
    model: [['grok-4.7', 'Grok 4.7'], ['grok-default', 'Grok default']],
    reasoning_effort: [['grok-default', 'Grok default']],
  }],
] as const) {
  test(`credential-shaped text in Grok's ${name} is never offered verbatim: a sensitive id is left out and Grok's text is redacted`, async () => {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      provider: { displayPolicy: createRedactingDisplayPolicy() },
      script: { initialize: (recorded) => ({ ...recorded, _meta: { ...(recorded._meta as Record<string, never>), modelState: modelState as never } }) },
    });
    try {
      const session = await harness.createSession();
      assert.equal(session.configuration.kind, 'selectable');
      if (session.configuration.kind !== 'selectable') return;
      const catalog = await session.configuration.listConfiguration();
      for (const [key, offered] of Object.entries(expected)) {
        const field = catalog.fields.find((candidate) => candidate.key === key);
        assert.deepEqual(field?.fieldKind === 'single_select' && field.options.map((option) =>
          option.optionId === 'grok-default' || option.description === undefined
            ? [option.optionId, option.label] : [option.optionId, option.label, option.description]), offered);
      }
      const published = JSON.stringify(catalog);
      assert.deepEqual(SECRETS.filter((secret) => published.includes(secret)), []);
      await assert.rejects(select(session, 'model', SIGNED_MODEL), /outside the offered catalog/u);
    } finally {
      await harness.cleanup();
    }
  });
}

const sentModels = (harness: ReturnType<typeof createGrokBuildAdapterHarness>) => harness.peer.received
  .filter((message) => message.method === 'session/set_config_option' && (message.params as { configId?: string }).configId === 'model')
  .map((message) => (message.params as { value?: string }).value);

test('a selection completes once Grok applied it, and Grok default undoes only the value Hostd sent', async () => {
  // Grok keeps a session's chosen model, so a later load reports it.
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    effectiveSettings,
    script: { sessionLoad: { models: { currentModelId: 'grok-4.5', availableModels: [] },
      configOptions: [grokBuildConfigOption('permission_mode', 'bypassPermissions')] } },
  });
  try {
    const session = await harness.createSession();
    await select(session, 'model', 'grok-4.5');
    assert.deepEqual(sentModels(harness), ['grok-4.5']);
    assert.equal((await select(session, 'permission_mode', 'bypassPermissions'))?.status, 'completed');
    assert.deepEqual(harness.peer.launches.map((launch) => launch.args), [
      ['agent', 'stdio'],
      ['--permission-mode', 'bypassPermissions', 'agent', 'stdio'],
    ]);
    assert.equal(harness.peer.received.filter((message) => message.method === 'session/load').length, 1);
    await select(session, 'model', 'grok-default');
    // session/new reported grok-4.7 before Hostd's change; it goes back on the running Grok.
    assert.deepEqual(sentModels(harness), ['grok-4.5', 'grok-4.7']);
    assert.deepEqual(await runTurn(session, '5'), []);
    assert.deepEqual(sentModels(harness), ['grok-4.5', 'grok-4.7']);
    assert.equal(harness.peer.launches.length, 2);
  } finally {
    await harness.cleanup();
  }
});

test("Grok default cannot undo a resumed session's earlier choice, and each return to it says what the session keeps", async () => {
  // Grok kept the model an earlier provider session chose, so Hostd never learns Grok's own one.
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    effectiveSettings,
    configuration: {
      kind: 'selected', revision: 'grok-configuration-5' as never, catalogRevision: 1,
      selections: [{ key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'grok-4.5' } }],
    },
    script: { sessionLoad: { models: { currentModelId: 'grok-4.5', availableModels: [] },
      configOptions: [grokBuildConfigOption('permission_mode', 'bypassPermissions')] } },
  });
  const kept = [['grok_default_not_restored',
    "The provider cannot return this session's model to Grok's own value, so the session keeps grok-4.5 until another value is chosen."]];
  try {
    const session = await harness.openSession();
    assert.deepEqual(await runTurn(session, '6'), []);
    await select(session, 'model', 'grok-default');
    assert.deepEqual(sentModels(harness), []);
    assert.deepEqual(await runTurn(session, '7'), kept);
    // A permission-mode change restarts Grok and applies the settings again; the same return is not repeated.
    assert.equal((await select(session, 'permission_mode', 'bypassPermissions'))?.status, 'completed');
    assert.equal(harness.peer.launches.length, 2);
    assert.deepEqual(await runTurn(session, '8'), []);

    await select(session, 'model', 'grok-4.6');
    await select(session, 'model', 'grok-default');
    // What the session held before Hostd's own change goes back, and it is still the earlier choice.
    assert.deepEqual(sentModels(harness), ['grok-4.6', 'grok-4.5']);
    assert.deepEqual(await runTurn(session, '9'), kept);
  } finally {
    await harness.cleanup();
  }
});

for (const [reply, configOptions] of [
  ['another value', [grokBuildConfigOption('model', 'grok-4.7')]],
  ['only another field', [grokBuildConfigOption('reasoning_effort', 'high')]],
  ['no options', []],
] as const) {
  test(`a selection Grok answers with ${reply} fails and leaves the session's configuration unchanged`, async () => {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      effectiveSettings,
      script: { onRequest(message) {
        if (message.method !== 'session/set_config_option') return undefined;
        const { configId, value } = message.params as { configId: string; value: string };
        const initial = GROK_BUILD_RECORDED_INITIALIZE().sessionNew as { configOptions: { id: string; currentValue: string }[] };
        return { configOptions: value === 'grok-4.5' ? [...configOptions]
          : initial.configOptions.map((option) => option.id === configId ? { ...option, currentValue: value } : option) };
      } },
    });
    try {
      const session = await harness.createSession();
      const result = await select(session, 'model', 'grok-4.5');
      assert.deepEqual([result?.status, result?.error?.code], ['failed', 'grok_build_configuration_not_applied']);
      assert.equal(session.configuration.kind, 'selectable');
      if (session.configuration.kind !== 'selectable') return;
      assert.equal(options(await session.configuration.listConfiguration(), 'model')?.current, 'grok-default');
    } finally {
      await harness.cleanup();
    }
  });
}

test('a selection Grok confirms in its own model_changed before an empty reply completes', async () => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    effectiveSettings,
    script: {
      onRequest(message, notify) {
        if (message.method !== 'session/set_config_option') return undefined;
        const { value } = message.params as { value: string };
        notify('_x.ai/session_notification', { sessionId: GROK_BUILD_TEST_THREAD_ID, update: { sessionUpdate: 'model_changed', model_id: value } });
        return { configOptions: [] };
      },
    },
  });
  try {
    const session = await harness.createSession();
    assert.equal((await select(session, 'model', 'grok-4.5'))?.status, 'completed');
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    assert.equal(options(await session.configuration.listConfiguration(), 'model')?.current, 'grok-4.5');
  } finally {
    await harness.cleanup();
  }
});

for (const mode of ['credential-bearing', 'display policy omission'] as const) {
  test(`a return to Grok default hides the retained model under ${mode}`, async () => {
    const hidden = mode === 'credential-bearing' ? SIGNED_MODEL : 'member-hidden-model';
    // session/new reports no model, so Hostd never learns Grok's own one to send back.
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      effectiveSettings,
      provider: { displayPolicy: mode === 'credential-bearing' ? createRedactingDisplayPolicy()
        : (value, { kind }) => kind === 'display' && value === hidden ? undefined : value },
      script: {
        sessionNew: { sessionId: GROK_BUILD_TEST_THREAD_ID },
        async onPrompt(turn) {
          turn.notify('_x.ai/session_notification', { sessionId: GROK_BUILD_TEST_THREAD_ID, update: { sessionUpdate: 'model_changed', model_id: hidden } });
          return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
        },
      },
    });
    try {
      const session = await harness.createSession();
      await select(session, 'model', 'grok-4.6');
      assert.deepEqual(await runTurn(session, '5'), []);
      await select(session, 'model', 'grok-default');
      assert.deepEqual(sentModels(harness), ['grok-4.6']);
      assert.deepEqual(await runTurn(session, '6'), [['grok_default_not_restored',
        "The provider cannot return this session's model to Grok's own value, so the session keeps its current model until another value is chosen."]]);
    } finally {
      await harness.cleanup();
    }
  });
}

test('choosing a value before the next turn withdraws the warning a return to Grok default left', async () => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    effectiveSettings,
    configuration: {
      kind: 'selected', revision: 'grok-configuration-5' as never, catalogRevision: 1,
      selections: [{ key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'grok-4.5' } }],
    },
    script: { sessionLoad: { models: { currentModelId: 'grok-4.5', availableModels: [] } } },
  });
  try {
    const session = await harness.openSession();
    assert.deepEqual(await runTurn(session, '6'), []);
    await select(session, 'model', 'grok-default');
    await select(session, 'model', 'grok-4.6');
    assert.deepEqual(sentModels(harness), ['grok-4.6']);
    assert.deepEqual(await runTurn(session, '7'), []);
  } finally {
    await harness.cleanup();
  }
});

test('an unlisted choice stays offered so a resumed session keeps its setting', async () => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    effectiveSettings,
    configuration: {
      kind: 'selected', revision: 'grok-configuration-4' as never, catalogRevision: 1,
      selections: [{ key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'grok-retired' } }],
    },
  });
  try {
    const session = await harness.openSession();
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    const model = options(await session.configuration.listConfiguration(), 'model');
    assert.equal(model?.current, 'grok-retired');
    assert.ok(model?.options.some(([optionId]) => optionId === 'grok-retired'));
    await assert.rejects(select(session, 'model', 'grok-unknown'), /outside the offered catalog/u);
  } finally {
    await harness.cleanup();
  }
});

test('the recorded Grok session agrees with its full model menu and restores selectable effort IDs', async () => {
  const recording = JSON.parse(await readFile(new URL('../fixtures/v1.0.88/initialize-and-session.json', import.meta.url), 'utf8'));
  const read = grokBuildSettingReaders(() => true, 'discover');
  const models = read.catalog(recording.sessionNew.models);
  const current = models.models.find(entry => entry.id === models.current)!;
  const start = read.opening(recording.sessionNew).current;
  const changed = read.config(recording.setReasoningEffort.configOptions);
  assert.ok(matchesGrokModel(start, current));
  assert.ok(matchesGrokModel(changed, current));
  assert.equal(start.effort?.current, current.defaultEffort);
  assert.equal(changed.effort?.current, 'low');
});

test('a bounded discovery marks untested models incomplete and reserves its final write for restoration', async () => {
  const models = Array.from({ length: 100 }, (_, i) => ({ id: 'model-' + i, label: 'Label ' + i, efforts: [] }));
  const ids = models.map(row => row.id);
  const writes: string[] = [];
  let current = ids[0]!;
  const menu = await probeGrokBuildPairs({
    catalog: { current, models }, original: { model: current }, permissionModes: [],
    state: () => ({ model: { current, ids } }),
    async select(_key, value) { current = value; writes.push(value); },
    async idle() { return { model: current }; },
  });
  assert.equal(writes.length, 65);
  assert.equal(writes.at(-1), ids[0]);
  assert.equal(menu.models.length, 64);
  assert.equal(menu.exclusions.length, 36);
  assert.ok(menu.exclusions.every(entry => entry.reason === 'incomplete'));
});
