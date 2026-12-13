// ------------------------------------------------------------------------------------------------
//                effectiveConfiguration.test.ts - The installed Codex's settings win unless a member chooses - Dependencies: recorded app-server
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import {
  applySelection,
  codexInstance,
  currentValue,
  defaultLabel,
  lastParams,
  nativeKeys,
  openSession,
  optionIds,
  runTurn,
} from './support/effectiveConfigurationInstance.js';
import { codexCatalogConfiguration } from './support/testConfiguration.js';

const recordedModels = CODEX_EFFECTIVE_CONFIGURATION.modelList.data;
const recordedEfforts = (model: string) => recordedModels.find((entry) => entry.model === model)!
  .supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort);

test("the host catalog offers the installed Codex's models and the default model's efforts, at Codex default", async (t) => {
  const fixture = await codexInstance(t, 'unset');
  const { catalog } = fixture;
  assert.deepEqual(catalog.fields.map(({ key }) => [key, currentValue(catalog, key)]),
    ['approval_policy', 'approvals_reviewer', 'model', 'permission_profile', 'reasoning_effort', 'sandbox_mode'].map((key) => [key, 'codex-default']));
  assert.deepEqual(optionIds(catalog, 'model'), ['codex-default', ...recordedModels.map(({ model }) => model).sort()]);
  assert.deepEqual(optionIds(catalog, 'reasoning_effort'), ['codex-default', ...recordedEfforts('gpt-6.1-sol')].sort());
  assert.equal(defaultLabel(catalog, 'model'), 'Codex default (GPT-6.1-Sol)');
  assert.equal(defaultLabel(catalog, 'reasoning_effort'), 'Codex default (low)');
  assert.equal(defaultLabel(catalog, 'sandbox_mode'), 'Codex default');

  const session = await openSession(fixture, codexCatalogConfiguration(catalog, 'codex-effective'), 'unset');
  t.after(() => session.close({ reason: 'other' }));
  await runTurn(session, 'unset-turn');
  assert.deepEqual(nativeKeys(lastParams(fixture.requests, 'thread/start')), []);
  assert.deepEqual(nativeKeys(lastParams(fixture.requests, 'turn/start')), []);
});

test("a member's Codex configuration is named under Codex default and never sent without a choice", async (t) => {
  for (const [name, labels] of [
    ['neverReadOnly', { approval_policy: 'Codex default (Never)', sandbox_mode: 'Codex default (Read only)' }],
    ['granularModel', {
      approval_policy: 'Codex default (granular)', approvals_reviewer: 'Codex default (Auto-review)',
      model: 'Codex default (GPT-6-Astra)',
    }],
  ] as const) {
    await t.test(name, async (t) => {
      const fixture = await codexInstance(t, name);
      for (const [key, label] of Object.entries(labels)) assert.equal(defaultLabel(fixture.catalog, key), label);
      const session = await openSession(fixture, codexCatalogConfiguration(fixture.catalog, 'codex-effective'), name);
      t.after(() => session.close({ reason: 'other' }));
      await runTurn(session, `${name}-turn`);
      assert.deepEqual(nativeKeys(lastParams(fixture.requests, 'thread/start')), []);
      assert.deepEqual(nativeKeys(lastParams(fixture.requests, 'turn/start')), []);
    });
  }
});

test("every Codex value a member chooses is sent, including Codex's documented defaults", async (t) => {
  const fixture = await codexInstance(t, 'unset');
  const session = await openSession(fixture, codexCatalogConfiguration(fixture.catalog, 'codex-effective', {
    approval_policy: 'on-request', approvals_reviewer: 'user', sandbox_mode: 'workspace-write',
    model: 'gpt-5.5', reasoning_effort: 'high',
  }), 'chosen');
  t.after(() => session.close({ reason: 'other' }));
  await runTurn(session, 'chosen-turn');
  const threadStart = lastParams(fixture.requests, 'thread/start');
  assert.deepEqual([threadStart.approvalPolicy, threadStart.approvalsReviewer, threadStart.sandbox],
    ['on-request', 'user', 'workspace-write']);
  const turnStart = lastParams(fixture.requests, 'turn/start');
  assert.deepEqual([turnStart.model, turnStart.effort, turnStart.approvalPolicy, turnStart.approvalsReviewer],
    ['gpt-5.5', 'high', 'on-request', 'user']);
});

test('a chosen model offers only the efforts Codex lists for it', async (t) => {
  const fixture = await codexInstance(t, 'unset');
  const session = await openSession(fixture, codexCatalogConfiguration(fixture.catalog, 'codex-effective'), 'model');
  t.after(() => session.close({ reason: 'other' }));
  await applySelection(session, 'model', 'gpt-5.5');
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') return;
  const listed = await session.configuration.listConfiguration();
  assert.deepEqual(optionIds(listed, 'reasoning_effort'), ['codex-default', ...recordedEfforts('gpt-5.5')].sort());
  assert.equal(defaultLabel(listed, 'reasoning_effort'), 'Codex default (medium)');
  await assert.rejects(applySelection(session, 'reasoning_effort', 'ultra'), /outside the offered catalog/u);
});
