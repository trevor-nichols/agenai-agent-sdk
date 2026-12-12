// ------------------------------------------------------------------------------------------------
//                configurationValues.test.ts - Catalog text through displayText, option ids as aliases (checklist 2, 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentConfigurationRevisionId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestInstance, openTestSession } from './support/harness.js';

const SECRET = 'sk-ant-FAKE-option-secret-0000000000000000';
const config = loadClaudeCodeFixture('config');
const initialization = config.events.find((event) => event.kind === 'client_result' && event.action === 'initializationResult')!;
const recordedModels = (initialization.result as { models: Record<string, unknown>[] }).models;
const planted = [...recordedModels, { value: `custom-${SECRET}`, displayName: `Custom ${SECRET}`, description: 'A custom model',
  supportedEffortLevels: ['low'] }];

/** The recorded config session, its initialization reporting `models`. */
function withModels(models: readonly Record<string, unknown>[]): ClaudeCodeSdkFixture {
  const answer = { ...initialization, result: { ...(initialization.result as object), models } };
  return { ...config, events: config.events.map((event) => (event === initialization ? answer : event)) };
}

type Option = { optionId: string; label: string; description?: string };
type Catalog = { revision: number; fields: { key: string; revision: number; currentValue: string; options: Option[] }[] };
const field = (catalog: Catalog, key: string) => catalog.fields.find((entry) => entry.key === key)!;

test('a native option value holding a credential is offered verbatim as its id, its label settled, and selects that value', async (t) => {
  const { instance, sdk, directory } = await openTestInstance(t, [withModels(planted), withModels(planted)], { extraSecretValues: [SECRET] });
  const catalog = await instance.configuration!.listConfiguration() as unknown as Catalog;
  const custom = field(catalog, 'model').options.find((option) => option.label.startsWith('Custom '))!;
  assert.equal(custom.optionId, `custom-${SECRET}`, 'an option id is a machine identifier');
  assert.equal(custom.label, 'Custom [REDACTED]');
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-alias'), workingDirectory: directory, onBindingCreated: () => undefined,
    configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('claude-alias-1'), catalogRevision: catalog.revision,
      selections: [{ key: 'model', fieldRevision: field(catalog, 'model').revision, value: { fieldKind: 'single_select', optionId: custom.optionId } }] },
  });
  assert.equal(sdk.received.options[1]!.model, `custom-${SECRET}`, 'Claude Code receives the raw native value');
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') return;
  const listed = await session.configuration.listConfiguration() as unknown as Catalog;
  assert.equal(field(listed, 'model').currentValue, custom.optionId);
  const sonnet = await session.configuration.applyConfigurationSelection({ selection: {
    key: 'model', expectedCatalogRevision: listed.revision, expectedFieldRevision: field(listed, 'model').revision,
    value: { fieldKind: 'single_select', optionId: 'sonnet' } } });
  assert.equal(sonnet.status, 'completed');
  const relisted = await session.configuration.listConfiguration() as unknown as Catalog;
  const back = await session.configuration.applyConfigurationSelection({ selection: {
    key: 'model', expectedCatalogRevision: relisted.revision, expectedFieldRevision: field(relisted, 'model').revision,
    value: { fieldKind: 'single_select', optionId: custom.optionId } } });
  assert.equal(back.status, 'completed');
  assert.deepEqual(sdk.received.controls.filter((control) => control.action === 'setModel').map((control) => control.args),
    [['sonnet'], [`custom-${SECRET}`]]);
  await session.close({ reason: 'shutdown' });
});

test('every native catalog string passes through the display policy exactly once', async (t) => {
  const seen: string[] = [];
  const { instance, directory } = await openTestInstance(t, [withModels(recordedModels), 'config'], {
    displayPolicy: (value, context) => {
      if (context.kind !== 'display') return value;
      seen.push(value);
      return `${value}§`;
    },
  });
  const catalog = await instance.configuration!.listConfiguration() as unknown as Catalog;
  const labels = (key: string) => field(catalog, key).options.filter((option) => option.optionId !== 'claude-default').map((option) => option.label);
  for (const label of [...labels('model'), ...labels('effort'), ...labels('permission_mode')]) assert.match(label, /^[^§]+§$/u, label);
  assert.ok(field(catalog, 'model').options.every((option) => option.description === undefined || /^[^§]+§$/u.test(option.description)));
  assert.equal(seen.some((value) => value.includes('§')), false, 'the policy never sees its own output');
  const { session } = await openTestSession(instance, directory);
  if (session.configuration.kind !== 'selectable') return;
  const listed = await session.configuration.listConfiguration() as unknown as Catalog;
  const harnessDefault = field(listed, 'permission_mode').options.find((option) => option.optionId === 'claude-default')!;
  assert.equal(harnessDefault.label, 'Claude Code default (default§)');
  await session.close({ reason: 'shutdown' });
});
