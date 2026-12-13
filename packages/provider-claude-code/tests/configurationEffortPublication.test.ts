// ------------------------------------------------------------------------------------------------
//                configurationEffortPublication.test.ts - Each model's effort menu and the flat fields through the display policy and the guard (D10, D19)
// ------------------------------------------------------------------------------------------------
// Menu labels take the effort field's own path: the display policy once, then the credential guard. Menu ids
// are machine identifiers, verbatim, as the catalog's top-level ids are. On republication a menu a later
// credential reaches is left out, and a flat option takes its field's fixed fallback.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentConfigurationCatalog } from '@agen-ai/agent-protocol';

import { claudeCodeConfigurationCatalog } from '../src/node/configuration.js';
import { protectClaudeCodePorts } from '../src/node/credentialPorts.js';
import { claudeCodePublication, createClaudeCodeCredentialGuard, withClaudeCodeCredentials } from '../src/node/credentials.js';
import { claudeCodeDeclaredSecret, claudeCodeVariableSecret } from '../src/node/credentialVariables.js';
import { createClaudeCodeDisplayPolicy, withClaudeCodeDisplayPolicy } from '../src/node/displayText.js';
import {
  effortEntry, listInstance, opening, openSession, RECORDED_LEVELS, RECORDED_MODELS, selectField, withModels, withoutXhigh, withRow,
} from './support/effortMenus.js';
import { openTestInstance } from './support/harness.js';

const SECRET = 'sk-ant-FAKE-effort-label-secret-0000000000';
/** Fields the port boundary reported as raw text. */
const unfitted = (diagnostics: readonly unknown[]) =>
  diagnostics.filter((diagnostic) => (diagnostic as { reasonCode?: string }).reasonCode === 'claude_code_text_unfitted');

test('menu labels pass the display policy once and are then masked, with the field key and option ids exact', async (t) => {
  const { instance, directory, diagnostics } = await openTestInstance(t, [withModels(RECORDED_MODELS), withModels(RECORDED_MODELS)], {
    extraSecretValues: [SECRET],
    displayPolicy: (value, context) => context.kind !== 'display' ? value : value === 'xhigh' ? `xhigh ${SECRET}` : `⟦${value}⟧`,
  });
  const shown = [['high', '⟦high⟧'], ['low', '⟦low⟧'], ['max', '⟦max⟧'], ['medium', '⟦medium⟧'], ['xhigh', 'xhigh [REDACTED]']];
  const instanceCatalog = await listInstance(instance);
  const { session, port } = await openSession(instance, directory, opening(instanceCatalog, {}));
  const catalogs = [instanceCatalog, await port.listConfiguration()];
  await session.close({ reason: 'shutdown' });
  // Controls: the effort field's own labels take this path, and every text reached publication through the fitter.
  assert.deepEqual(selectField(instanceCatalog, 'effort').options.slice(1).map((option) => [option.optionId, option.label]), shown);
  assert.deepEqual(unfitted(diagnostics), []);
  for (const catalog of catalogs) {
    for (const model of ['default', 'sonnet']) {
      assert.deepEqual(effortEntry(catalog, model), { fieldKey: 'effort', options: [
        { optionId: 'claude-default', label: 'Claude Code default' },
        ...shown.map(([optionId, label]) => ({ optionId, label })),
      ] }, model);
    }
  }
});

test('a level holding a credential is a menu option id verbatim, its label masked', async (t) => {
  const planted = withRow('haiku', { supportedEffortLevels: [...RECORDED_LEVELS, `custom-${SECRET}`] });
  const { instance } = await openTestInstance(t, [withModels(planted)], { extraSecretValues: [SECRET] });
  const catalog = await listInstance(instance);
  // Control: Claude's default row lists no such level, so the effort field offers none.
  assert.equal(selectField(catalog, 'effort').options.some((option) => option.optionId.startsWith('custom-')), false);
  assert.deepEqual(effortEntry(catalog, 'haiku')?.options.find((option) => option.optionId.startsWith('custom-')),
    { optionId: `custom-${SECRET}`, label: 'custom-[REDACTED]' });
});

test("a menu's Claude default passes the guard as its levels do: a credential spelled like it is masked and the listing stands", () => {
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret('Claude Code default')])!;
  const catalog = withClaudeCodeCredentials(guard, () => claudeCodeConfigurationCatalog({
    models: RECORDED_MODELS, permissionModes: [], root: false, revision: 1, selections: {}, effective: {} }));
  // Control: the effort field's own Claude default is masked the same way.
  assert.equal(selectField(catalog, 'effort').options[0]?.label, '[REDACTED]');
  assert.deepEqual(effortEntry(catalog, 'opus')?.options[0], { optionId: 'claude-default', label: '[REDACTED]' });
});

test('a catalog published again after the guard learned a credential masks its menus anew, as published output', () => {
  const LATE = 'sk-ant-FAKE-effort-learned-later-000000000';
  const reported: string[] = [];
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret(SECRET)], { onUnfitted: (field) => reported.push(field) })!;
  const models = withRow('haiku', { supportedEffortLevels: [...RECORDED_LEVELS, `late-${LATE}`] });
  const catalog = withClaudeCodeCredentials(guard, () => claudeCodeConfigurationCatalog({
    models, permissionModes: [], root: false, revision: 1, selections: {}, effective: {} }));
  const late = (published: AgentConfigurationCatalog) => effortEntry(published, 'haiku')?.options.find((option) => option.optionId === `late-${LATE}`);
  assert.deepEqual(late(catalog), { optionId: `late-${LATE}`, label: `late-${LATE}` });
  guard.learn([claudeCodeDeclaredSecret(LATE)]);
  const republished = withClaudeCodeCredentials(guard, () => claudeCodePublication<AgentConfigurationCatalog>(catalog));
  assert.deepEqual(late(republished), { optionId: `late-${LATE}`, label: 'late-[REDACTED]' });
  assert.equal(effortEntry(republished, 'haiku')?.fieldKey, 'effort');
  // Built again from its drafts, never judged as raw text.
  assert.deepEqual(reported, []);
});

/** The catalog with only opus's menu taken away: opus stays selectable and every other menu stays as it was. */
function withoutOpusMenu(catalog: AgentConfigurationCatalog): AgentConfigurationCatalog {
  return { ...catalog, fields: catalog.fields.map((field) => field.fieldKind !== 'single_select' || field.key !== 'model' ? field : {
    ...field, options: field.options.map(({ dependentOptions, ...option }) =>
      option.optionId === 'opus' || dependentOptions === undefined ? option : { ...option, dependentOptions }),
  }) };
}

const LATER = [
  ['a policy label holding it', 'sk-ant-FAKE-effort-projection-later-0000000', (late: string) => `xhigh via ${late}`],
  ['a policy label that is it', 'local-dev', (late: string) => late],
  ["Claude's own label, left blank by it", 'xhigh', undefined],
] as const;

for (const [name, late, shown] of LATER) {
  test(`a menu whose wording a credential learned later reaches is left out on republication: ${name}`, () => {
    const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret(SECRET)])!;
    const formatted: string[] = [];
    const policy = createClaudeCodeDisplayPolicy(shown && ((value, context) => {
      if (context.kind !== 'display') return value;
      formatted.push(value);
      return value === 'xhigh' ? shown(late) : value;
    }), guard);
    const others = RECORDED_MODELS.map((model) => String(model.value)).filter((value) => value !== 'opus');
    const catalog = withClaudeCodeDisplayPolicy(policy, () => claudeCodeConfigurationCatalog({
      models: withoutXhigh(...others), permissionModes: [], root: false, revision: 1, selections: {}, effective: {} }));
    // Controls: only opus offers xhigh, so the effort field lacks it, and opus's menu shows the label as first published.
    assert.equal(selectField(catalog, 'effort').options.some(({ optionId }) => optionId === 'xhigh'), false);
    assert.equal(effortEntry(catalog, 'opus')?.options.find(({ optionId }) => optionId === 'xhigh')?.label, shown ? shown(late) : 'xhigh');
    guard.learn([claudeCodeDeclaredSecret(late)]);
    const republished = withClaudeCodeCredentials(guard, () => claudeCodePublication<AgentConfigurationCatalog>(catalog));
    assert.deepEqual(republished, withoutOpusMenu(catalog));
    if (shown) {
      assert.equal(JSON.stringify(republished).includes(late), false);
      assert.deepEqual(formatted.filter((value) => value === 'xhigh'), ['xhigh']);
    }
  });
}

const flatXhigh = (catalog: AgentConfigurationCatalog) => selectField(catalog, 'effort').options.find(({ optionId }) => optionId === 'xhigh');

/** The catalog with every model's menu taken away, as each offers xhigh, and the effort field's xhigh under the field's fallback. */
function withFlatFallback(catalog: AgentConfigurationCatalog): AgentConfigurationCatalog {
  return { ...catalog, fields: catalog.fields.map((field) => field.fieldKind !== 'single_select' ? field : {
    ...field, options: field.options.map(({ dependentOptions: _menu, ...option }) =>
      field.key === 'effort' && option.optionId === 'xhigh' ? { ...option, label: 'Effort level' } : option),
  }) };
}

for (const [name, late, shown] of LATER) {
  test(`a flat option whose label a credential learned later reaches takes its field's fallback on republication: ${name}`, () => {
    const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret(SECRET)])!;
    const formatted: string[] = [];
    const policy = createClaudeCodeDisplayPolicy(shown && ((value, context) => {
      if (context.kind !== 'display') return value;
      formatted.push(value);
      return value === 'xhigh' ? shown(late) : value;
    }), guard);
    const catalog = withClaudeCodeDisplayPolicy(policy, () => claudeCodeConfigurationCatalog({
      models: RECORDED_MODELS, permissionModes: [], root: false, revision: 1, selections: {}, effective: {} }));
    // Control: Claude's default row offers xhigh, so the effort field lists it, labelled as first published.
    assert.deepEqual(flatXhigh(catalog), { optionId: 'xhigh', label: shown ? shown(late) : 'xhigh' });
    guard.learn([claudeCodeDeclaredSecret(late)]);
    const republished = withClaudeCodeCredentials(guard, () => claudeCodePublication<AgentConfigurationCatalog>(catalog));
    assert.deepEqual(republished, withFlatFallback(catalog));
    if (shown) {
      assert.equal(JSON.stringify(republished).includes(late), false);
      assert.deepEqual(formatted.filter((value) => value === 'xhigh'), ['xhigh']);
    }
  });
}

test("a flat option's fixed label passes the guard as Claude's own labels do: a credential spelled like it is masked", () => {
  const late = 'sk-ant-FAKE-effort-fixed-label-later-0000000';
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret('Effort level')])!;
  const policy = createClaudeCodeDisplayPolicy((value, context) => (context.kind === 'display' && value === 'xhigh' ? `xhigh via ${late}` : value), guard);
  const catalog = withClaudeCodeDisplayPolicy(policy, () => claudeCodeConfigurationCatalog({
    models: RECORDED_MODELS, permissionModes: [], root: false, revision: 1, selections: {}, effective: {} }));
  guard.learn([claudeCodeDeclaredSecret(late)]);
  const republished = withClaudeCodeCredentials(guard, () => claudeCodePublication<AgentConfigurationCatalog>(catalog));
  assert.deepEqual(flatXhigh(republished), { optionId: 'xhigh', label: '[REDACTED]' });
});

test("a five-character sign-in variable spelling a flat label, learned in the instance listing's window, takes the fallback and the listing stands", async () => {
  const short = claudeCodeVariableSecret('ANTHROPIC_AUTH_TOKEN', 'xhigh');
  // Controls: a documented sign-in variable is learned at any length; the same value under an ordinary name is not.
  assert.ok(short);
  assert.equal(claudeCodeVariableSecret('MY_SERVICE_TOKEN', 'xhigh'), undefined);
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret(SECRET)])!;
  const policy = createClaudeCodeDisplayPolicy(undefined, guard);
  const sources = { models: RECORDED_MODELS, permissionModes: [], root: false, revision: 1, selections: {}, effective: {} };
  const first = withClaudeCodeDisplayPolicy(policy, () => claudeCodeConfigurationCatalog(sources));
  assert.deepEqual(flatXhigh(first), { optionId: 'xhigh', label: 'xhigh' });
  const instance = { configuration: { async listConfiguration() {
    await Promise.resolve();
    const catalog = claudeCodeConfigurationCatalog(sources);
    // Learned in the one microtask between the listing's synchronous build and the port's conversion.
    queueMicrotask(() => guard.learn([short]));
    return catalog;
  } } };
  const port = protectClaudeCodePorts(guard, instance, (operation) => withClaudeCodeDisplayPolicy(policy, operation));
  const listed = await port.configuration.listConfiguration();
  assert.equal(guard.generation(), 1);
  assert.deepEqual(listed, withFlatFallback(first));
});

test('on republication a model option takes its fallback label, a description is dropped and the harness default takes its own name, where a credential learned later reaches them', () => {
  const late = 'sk-ant-FAKE-model-text-learned-later-0000000';
  const recorded = (value: string) => RECORDED_MODELS.find((row) => row.value === value)!.description as string;
  const sonnet = recorded('sonnet');
  const rewritten = new Set(['Opus', 'opus', sonnet]);
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret(SECRET)])!;
  const policy = createClaudeCodeDisplayPolicy((value, context) => (context.kind === 'display' && rewritten.has(value) ? `${value} via ${late}` : value), guard);
  const catalog = withClaudeCodeDisplayPolicy(policy, () => claudeCodeConfigurationCatalog({
    models: withRow('haiku', { description: 'terse' }), permissionModes: [], root: false, revision: 1, selections: {}, effective: { model: 'opus' } }));
  const texts = (published: AgentConfigurationCatalog) => selectField(published, 'model').options
    .filter(({ optionId }) => ['claude-default', 'haiku', 'opus', 'sonnet'].includes(optionId))
    .map(({ optionId, label, description }) => [optionId, label, description]);
  const opus = recorded('opus');
  // Control: as first published, each text reads as the policy or Claude wrote it.
  assert.deepEqual(texts(catalog), [['claude-default', `Claude Code default (opus via ${late})`, undefined], ['haiku', 'Haiku', 'terse'],
    ['opus', `Opus via ${late}`, opus], ['sonnet', 'Sonnet', `${sonnet} via ${late}`]]);
  // `terse` is Claude's own description, which the replacement no longer fits: it would publish blank.
  guard.learn([claudeCodeDeclaredSecret(late), claudeCodeDeclaredSecret('terse')]);
  const republished = withClaudeCodeCredentials(guard, () => claudeCodePublication<AgentConfigurationCatalog>(catalog));
  assert.deepEqual(texts(republished), [['claude-default', 'Claude Code default', undefined], ['haiku', 'Haiku', undefined],
    ['opus', 'Claude model', opus], ['sonnet', 'Sonnet', undefined]]);
  assert.equal(JSON.stringify(republished).includes(late), false);
});
