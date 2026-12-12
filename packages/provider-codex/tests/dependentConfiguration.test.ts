// ------------------------------------------------------------------------------------------------
//                dependentConfiguration.test.ts - Codex's per-model effort menus and session opening
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { safeParseAgentSessionConfigurationFor, type AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { findConfigurationDependentOptionsIssue } from '@agen-ai/agent-runtime/testing';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import {
  codexInstance,
  FRESH_THREAD_SETTINGS,
  lastParams,
  openSession,
  optionIds,
  runTurn,
  selectField,
} from './support/effectiveConfigurationInstance.js';
import { assertLiveDependentOptions } from './support/liveDependentOptions.js';
import { codexCatalogConfiguration } from './support/testConfiguration.js';

function models(catalog: AgentConfigurationCatalog) {
  return selectField(catalog, 'model').options;
}

test('live catalog witness counts recorded explicit models with effort menus, including zero', async (t) => {
  const { catalog } = await codexInstance(t, 'unset');
  const withoutMenus = { ...catalog, fields: catalog.fields.map((field) =>
    field.key === 'model' && field.fieldKind === 'single_select'
      ? { ...field, options: field.options.map(({ dependentOptions: _menus, ...option }) => option) } : field) };
  const reports: string[] = [];
  const reporter = { diagnostic: (message: string) => { reports.push(message); } };
  assertLiveDependentOptions(reporter, catalog);
  assertLiveDependentOptions(reporter, withoutMenus);
  assert.deepEqual(reports, [
    'dependent options catalog: {"ran":true,"validated":true,"qualifyingModelOptions":9}',
    'dependent options catalog: {"ran":true,"validated":true,"qualifyingModelOptions":0}',
  ]);
});

function codexDefault(label: string, configured = false) {
  return {
    optionId: 'codex-default',
    label,
    description: configured
      ? "Uses the user's own Codex configuration for this setting."
      : "Uses Codex's own default for this setting.",
  };
}

function openingPair(catalog: AgentConfigurationCatalog, model: string) {
  return codexCatalogConfiguration(catalog, 'codex-dependent-opening', { model, reasoning_effort: 'ultra' });
}

function assertEffortRefused(catalog: AgentConfigurationCatalog, model: string) {
  const configuration = openingPair(catalog, model);
  const result = safeParseAgentSessionConfigurationFor(catalog, configuration);
  assert.equal(result.success, false);
  assert.equal(configuration.kind, 'selected');
  assert.deepEqual(result.issues.map(({ path }) => path), [
    ['selections', configuration.selections.findIndex(({ key }) => key === 'reasoning_effort'), 'value', 'optionId'],
  ]);
}

test('the wide recorded catalog exposes all nine complete native effort menus', async (t) => {
  const { catalog } = await codexInstance(t, 'unset');

  await t.test('control: the harness-default model has no entry and the flat list includes ultra', () => {
    assert.deepEqual(models(catalog).find(({ optionId }) => optionId === 'codex-default'), {
      optionId: 'codex-default', label: 'Codex default (GPT-6.1-Sol)', description: "Uses Codex's own default for this setting.",
    });
    assert.deepEqual(optionIds(catalog, 'reasoning_effort'), ['codex-default', 'high', 'low', 'max', 'medium', 'ultra', 'xhigh']);
  });

  await t.test('publishes the exact wording, membership and advertised defaults from the recording', () => {
    const actual = Object.fromEntries(models(catalog).filter(({ optionId }) => optionId !== 'codex-default')
      .map(({ optionId, dependentOptions }) => [optionId, dependentOptions]));
    const expected = Object.fromEntries(CODEX_EFFECTIVE_CONFIGURATION.modelList.data.map((model) => [model.model, [{
      fieldKey: 'reasoning_effort',
      defaultOptionId: model.defaultReasoningEffort,
      options: [codexDefault(`Codex default (${model.defaultReasoningEffort})`), ...model.supportedReasoningEfforts
        .map(({ reasoningEffort: optionId, description }) => ({ optionId, label: optionId, description }))
        .sort((left, right) => left.optionId.localeCompare(right.optionId))],
    }]]));
    assert.deepEqual(actual, expected);
    const sizes = Object.values(actual).flatMap((entries) => entries?.map(({ options }) => options.length) ?? []);
    assert.equal(sizes.length, 9);
    assert.equal(sizes.reduce((sum, size) => sum + size, 0), 59);
    assert.equal(Math.max(...sizes), 7);
  });

  await t.test('refuses GPT-5.5 with ultra despite the wide flat effort list', () => {
    assertEffortRefused(catalog, 'gpt-5.5');
  });
});

test('publishes complete-empty and complete sibling menus and omits incomplete menus whole', async (t) => {
  const medium = { reasoningEffort: 'medium', description: 'Balanced for the sibling model' };
  const data: readonly CodexJsonObject[] = [
    { model: 'sibling', isDefault: true, supportedReasoningEfforts: [medium], defaultReasoningEffort: 'medium' },
    { model: 'empty', supportedReasoningEfforts: [] },
    { model: 'missing' },
    { model: 'non-array', supportedReasoningEfforts: medium },
    { model: 'non-object', supportedReasoningEfforts: [medium, null] },
    { model: 'invalid', supportedReasoningEfforts: [medium, { reasoningEffort: ' ' }] },
    { model: 'duplicate', supportedReasoningEfforts: [medium, medium] },
    { model: 'reserved', supportedReasoningEfforts: [medium, { reasoningEffort: 'codex-default' }] },
    { model: 'unrepresentable', supportedReasoningEfforts: [medium, { reasoningEffort: '😀'.repeat(129) }] },
    { model: 'unlisted-default', supportedReasoningEfforts: [{ ...medium, description: 'Balanced with another model' }], defaultReasoningEffort: 'high' },
  ];
  const { catalog } = await codexInstance(t, 'unset', FRESH_THREAD_SETTINGS, {
    probeAnswers: { 'model/list': { result: { data, nextCursor: null } } },
  });
  const actual = Object.fromEntries(models(catalog).map(({ optionId, dependentOptions }) => [optionId, dependentOptions]));
  assert.deepEqual(actual, {
    'codex-default': undefined,
    duplicate: undefined,
    empty: [{
      fieldKey: 'reasoning_effort',
      options: [{
        optionId: 'codex-default', label: 'Codex default',
        description: "Codex chooses this setting from the user's Codex configuration or its own defaults.",
      }],
    }],
    invalid: undefined,
    missing: undefined,
    'non-array': undefined,
    'non-object': undefined,
    reserved: undefined,
    sibling: [{ fieldKey: 'reasoning_effort', defaultOptionId: 'medium', options: [
      codexDefault('Codex default (medium)'), { optionId: 'medium', label: 'medium', description: 'Balanced for the sibling model' },
    ] }],
    'unlisted-default': [{ fieldKey: 'reasoning_effort', options: [
      codexDefault('Codex default (high)'), { optionId: 'medium', label: 'medium', description: 'Balanced with another model' },
    ] }],
    unrepresentable: undefined,
  });
});

test('Luna configuration admits Sol with ultra through the protocol opening check', async (t) => {
  const recorded = CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead;
  const fixture = await codexInstance(t, 'unset', FRESH_THREAD_SETTINGS, {
    configRead: { ...recorded, config: { ...recorded.config, model: 'gpt-6-luna', model_reasoning_effort: 'high' } },
  });
  const { catalog } = fixture;
  const requested = openingPair(catalog, 'gpt-6.1-sol');
  const parsed = safeParseAgentSessionConfigurationFor(catalog, requested);

  await t.test('control: Luna supplies the narrow flat list and GPT-5.5 with ultra is refused', () => {
    assert.deepEqual(optionIds(catalog, 'reasoning_effort'), ['codex-default', 'high', 'low', 'max', 'medium', 'xhigh']);
    assertEffortRefused(catalog, 'gpt-5.5');
  });

  await t.test('admits the selected Sol pair outside the narrow flat list', () => {
    assert.deepEqual(parsed, { success: true, data: requested });
  });

  await t.test('labels each effort sentinel with configured high and retains the advertised default', () => {
    for (const [model, advertised] of [['gpt-6-luna', 'medium'], ['gpt-6.1-sol', 'low']] as const) {
      const entry = models(catalog).find(({ optionId }) => optionId === model)?.dependentOptions?.[0];
      assert.equal(entry?.defaultOptionId, advertised);
      assert.deepEqual(entry.options[0], codexDefault('Codex default (high)', true));
    }
  });

  // The control also opens on the baseline, whose protocol check refuses this pair.
  const session = await openSession(fixture, parsed.success ? parsed.data : requested, 'sol-ultra');
  t.after(() => session.close({ reason: 'other' }));
  assert.equal(session.configuration.kind, 'selectable');
  const listed = await session.configuration.listConfiguration();

  await t.test('control: the explicit Sol session passes the list-time conformance check', () => {
    assert.equal(selectField(listed, 'model').currentValue, 'gpt-6.1-sol');
    assert.equal(findConfigurationDependentOptionsIssue(listed), undefined);
  });

  await t.test('the current Sol model carries its effort menu on the explicit session', () => {
    const { currentValue, options } = selectField(listed, 'model');
    const entry = options.find(({ optionId }) => optionId === currentValue)?.dependentOptions?.[0];
    assert.deepEqual(entry?.options.map(({ optionId }) => optionId), ['codex-default', 'high', 'low', 'max', 'medium', 'ultra', 'xhigh']);
  });

  await t.test('control: the driver forwards the supplied model and effort on the first turn', async () => {
    await runTurn(session, 'sol-ultra');
    const threadStart = lastParams(fixture.requests, 'thread/start');
    assert.equal(Object.hasOwn(threadStart, 'effort'), false);
    assert.equal(Object.hasOwn(threadStart, 'reasoningEffort'), false);
    const firstTurn = fixture.requests.find(({ method }) => method === 'turn/start')?.params;
    assert.deepEqual([firstTurn?.model, firstTurn?.effort], ['gpt-6.1-sol', 'ultra']);
  });
});
