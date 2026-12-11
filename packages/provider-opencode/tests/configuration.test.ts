// ------------------------------------------------------------------------------------------------
//                configuration.test.ts - OpenCode agents, models and variants as session configuration
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentConfigurationCatalog, AgentSingleSelectConfigurationField } from '@agen-ai/agent-protocol';

import {
  createOpenCodeHarness,
  openCodeSelectedConfiguration,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
  select,
  type OpenCodeHarness,
} from './support/harness.js';
import { openCodeRecordingPath } from '../src/testing/index.js';
import { memberTextPolicy } from './support/policies.js';

const options = (catalog: AgentConfigurationCatalog, key: string) => {
  const field = catalog.fields.find((candidate) => candidate.key === key);
  assert.ok(field?.fieldKind === 'single_select');
  return { current: field.currentValue, options: field.options.map((option) => [option.optionId, option.label]) };
};

const modelPosts = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.method === 'POST' && /\/(model|agent|prompt)$/u.test(entry.path))
  .map((entry) => [entry.path.replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body.model ?? entry.body.agent ?? null]);

test('configuration offers the installed OpenCode\'s primary agents, models and variants, with OpenCode default current', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'] });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Work'), (request) => select(request, 'once'));
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    const catalog = await session.configuration.listConfiguration();
    assert.deepEqual(options(catalog, 'agent'), { current: 'opencode-default', options: [
      ['build', 'Build'], ['opencode-default', 'OpenCode default (Build)'], ['plan', 'Plan'],
    ] });
    assert.deepEqual(options(catalog, 'model'), { current: 'opencode-default', options: [
      ['openai/gpt-6-luna', 'GPT-6 Luna'], ['openai/gpt-6.1-sol', 'GPT-6.1 Sol'], ['openai/gpt-6.1-terra', 'GPT-6.1 Terra'],
      ['opencode-default', 'OpenCode default (GPT-6.2 Sol)'], ['opencode/big-pickle', 'Big Pickle'], ['opencode/flint-40b-free', 'Flint 40B Free'],
      ['opencode/nemotron-3.5-super-vl-free', 'Nemotron 3.5 Super VL Free'],
    ] });
    assert.deepEqual(options(catalog, 'variant').options.map(([id]) => id), ['high', 'low', 'max', 'medium', 'opencode-default', 'xhigh']);
    assert.deepEqual(modelPosts(harness), [['prompt', null]], 'OpenCode default sends no selection to a fresh session');
  } finally {
    await harness.dispose();
  }
});

test('a chosen model and variant reach OpenCode\'s session, and OpenCode default gives the variant back to OpenCode', async () => {
  const harness = await createOpenCodeHarness({ events: ['model-variant'] });
  try {
    const session = await harness.createSession(openCodeSelectedConfiguration([
      { key: 'model', optionId: 'openai/gpt-6.2-sol' }, { key: 'variant', optionId: 'low' },
    ]));
    await runOpenCodeTurn(session, openCodeTurn('Say hi', '1'));
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    const applied = await session.configuration.applyConfigurationSelection({ selection: {
      key: 'variant', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'opencode-default' },
    } });
    assert.deepEqual(applied, { status: 'completed' });
    await runOpenCodeTurn(session, openCodeTurn('Reply with OK', '2'));
    assert.deepEqual(modelPosts(harness), [
      ['model', { providerID: 'openai', id: 'gpt-6.2-sol', variant: 'low' }],
      ['prompt', null],
      ['model', { providerID: 'openai', id: 'gpt-6.2-sol', variant: 'default' }],
      ['prompt', null],
    ]);
  } finally {
    await harness.dispose();
  }
});

test('a selection OpenCode does not apply fails and the session keeps its previous configuration', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], ignoreSelections: true });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Work'), (request) => select(request, 'once'));
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    const applied = await session.configuration.applyConfigurationSelection({ selection: {
      key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'plan' },
    } });
    assert.equal(applied.status, 'failed');
    assert.equal(applied.status === 'failed' && applied.error?.code, 'opencode_configuration_not_applied');
    assert.equal(options(await session.configuration.listConfiguration(), 'agent').current, 'opencode-default');
  } finally {
    await harness.dispose();
  }
});

test('OpenCode refusing a stored agent fails that turn only; the session goes on', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: ['execution-failures'] });
  try {
    const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'agent', optionId: 'no-such-agent' }]));
    const failed = await runOpenCodeTurn(session, openCodeTurn('Say hi', '1'));
    const terminal = failed.at(-1);
    assert.ok(terminal?.type === 'turn.completed' && terminal.payload.outcome === 'failed');
    assert.equal(terminal.payload.error?.code, 'opencode_execution_failed');
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    assert.equal((await session.configuration.applyConfigurationSelection({ selection: {
      key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'build' },
    } })).status, 'completed');
    // The failed turn removed its undelivered prompt (R1), so the next execution runs only its own; it fails on its model.
    const second = (await runOpenCodeTurn(session, openCodeTurn('Say hi', '2'))).at(-1);
    assert.ok(second?.type === 'turn.completed' && second.payload.outcome === 'failed');
    assert.equal(second.payload.reason, 'provider.no-route');
    assert.deepEqual(harness.requests().filter((entry) => entry.kind === 'delivered').map((entry) => entry.inboxID), ['msg_1eeb61126001CJTiruya2FiK4x']);
    assert.deepEqual(modelPosts(harness).filter(([path]) => path === 'agent'), [['agent', 'no-such-agent'], ['agent', 'build']]);
  } finally {
    await harness.dispose();
  }
});

test('OpenCode default names OpenCode\'s own agent and model only where the whole label stays text members can be shown', async () => {
  const recorded = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
  for (const [agentName, modelName, agentLabel, modelLabel] of [
    ['Build', 'GPT-6.2 Sol (May 2026)', 'OpenCode default (Build)', 'OpenCode default (GPT-6.2 Sol (May 2026))'],
    ['Construire ✓', 'Llama 3.1 405B / Instruct', 'OpenCode default', 'OpenCode default'],
    ['Build', 'Modèle léger', 'OpenCode default (Build)', 'OpenCode default'],
    ['Build', 'Preview sk-proj-Q1w2E3r4T5y6U7i8n9 build', 'OpenCode default (Build)', 'OpenCode default'],
    ['Build', 'M'.repeat(102), 'OpenCode default (Build)', 'OpenCode default'],
    ['Build', 'M'.repeat(101), 'OpenCode default (Build)', `OpenCode default (${'M'.repeat(101)})`],
  ] as const) {
    const catalogs = structuredClone(recorded);
    catalogs.defaultModel.data.name = modelName;
    catalogs.agents.data = catalogs.agents.data.map((agent: Record<string, unknown>) => (agent.id === 'build' ? { ...agent, name: agentName } : agent));
    // Hostd's member-text rule, applied as the binding's display policy (D33).
    const harness = await createOpenCodeHarness({ events: ['native-turn'], catalogs }, { options: { displayPolicy: memberTextPolicy } });
    try {
      const session = await harness.createSession();
      assert.equal(session.configuration.kind, 'selectable');
      if (session.configuration.kind !== 'selectable') return;
      const catalog = await session.configuration.listConfiguration();
      const defaultLabel = (key: string) => options(catalog, key).options.find(([id]) => id === 'opencode-default')?.[1];
      assert.deepEqual([defaultLabel('agent'), defaultLabel('model'), defaultLabel('variant')], [agentLabel, modelLabel, 'OpenCode default'], modelName);
    } finally {
      await harness.dispose();
    }
  }
});

function assertRetainedMenus(field: AgentSingleSelectConfigurationField, count: number, unknown: readonly string[]) {
  const entries = field.options.flatMap(({ dependentOptions }) => dependentOptions ?? []);
  assert.equal(entries.reduce((total, { options }) => total + options.length, 0), count);
  assert.deepEqual(field.options.filter(({ dependentOptions }) => !dependentOptions).map(({ optionId }) => optionId), unknown);
}

async function checkPreferredOverflow(variantStress: boolean) {
  const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
  const recorded = catalogs.models.data as Record<string, unknown>[];
  const model = (id: string, name: string) => ({ ...recorded[0], providerID: 'openrouter', id, name,
    variants: variantStress ? recorded[0]!.variants : [] });
  const vendor = Array.from({ length: 150 }, (_, index) => model(`vendor/model-${String(index).padStart(3, '0')}`, `Vendor Model ${index}`)).reverse();
  catalogs.models.data = [model('aaa/secret-name', 'Preview sk-proj-Q1w2E3r4T5y6U7i8n9 build'), ...vendor,
    model(`x${'y'.repeat(260)}`, 'Too long'), ...recorded, catalogs.defaultModel.data];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], catalogs }, { options: { displayPolicy: memberTextPolicy } });
  try {
    const state = join(harness.home, '.local', 'state', 'opencode');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'model.json'), JSON.stringify({
      favorite: [{ providerID: 'openrouter', modelID: 'vendor/model-007' }, { providerID: 'gone', modelID: 'no-longer-listed' }],
      recent: [{ providerID: 'opencode', modelID: 'big-pickle' }, { providerID: 'openrouter', modelID: 'vendor/model-007' }],
      variant: {},
    }));
    const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: 'zzz/kept-choice' }]));
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    const field = (await session.configuration.listConfiguration()).fields.find(({ key }) => key === 'model');
    assert.ok(field?.fieldKind === 'single_select');
    // Control: the flat field keeps OpenCode default, the session's choice, preferences, then list order.
    const preferred = ['opencode-default', 'zzz/kept-choice', 'openai/gpt-6.2-sol', 'openrouter/vendor/model-007', 'opencode/big-pickle'];
    const inOpenCodeOrder = ['openrouter/aaa/secret-name', ...vendor.map((entry) => `openrouter/${entry.id}`)].filter((id) => !preferred.includes(id));
    assert.equal(field.currentValue, 'zzz/kept-choice');
    assert.deepEqual(field.options.map(({ optionId }) => optionId),
      [...preferred, ...inOpenCodeOrder.slice(0, 100 - preferred.length)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)));
    const byId = new Map(field.options.map(({ dependentOptions: _dependentOptions, ...option }) => [option.optionId, option]));
    assert.deepEqual(byId.get('openrouter/vendor/model-149'), { optionId: 'openrouter/vendor/model-149', label: 'Vendor Model 149' });
    assert.ok(!byId.get('openrouter/aaa/secret-name')?.label.includes('Q1w2E3r4'), 'OpenCode\'s name is redacted, not dropped');
    assert.equal(byId.get('zzz/kept-choice')?.label, 'Current choice', 'a choice whose id is not member text keeps the plain label');
    assert.equal(byId.get('opencode-default')?.label, 'OpenCode default (GPT-6.2 Sol)');
    assertRetainedMenus(field, variantStress ? 679 : 103, ['opencode-default', 'zzz/kept-choice']);
  } finally {
    await harness.dispose();
  }
}

test('past 100 model options, retained current, preferred and listed choices carry 103 variant descriptors', () => checkPreferredOverflow(false));

test('retained overflow models with Terra\'s variants carry 679 descriptors', () => checkPreferredOverflow(true));

test('a listed selection retains its place among the first 100, with 104 variant descriptors', async () => {
  const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
  const recorded = catalogs.models.data as Record<string, unknown>[];
  const listed = { ...recorded[1], description: 'OpenCode\'s own description of this model.' };
  const vendor = Array.from({ length: 150 }, (_, index) => ({ ...recorded[0], providerID: 'openrouter', id: `vendor/model-${String(index).padStart(3, '0')}`,
    name: `Vendor Model ${index}`, variants: [] }));
  catalogs.models.data = [...vendor, listed];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], catalogs });
  try {
    const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-sol' }]));
    assert.equal(session.configuration.kind, 'selectable');
    if (session.configuration.kind !== 'selectable') return;
    const field = (await session.configuration.listConfiguration()).fields.find(({ key }) => key === 'model');
    assert.ok(field?.fieldKind === 'single_select');
    // Control: the listed selection keeps its flat wording and its place among the first 100.
    assert.equal(field.options.length, 100);
    assert.equal(field.currentValue, 'openai/gpt-6.1-sol');
    assert.deepEqual(field.options.map(({ dependentOptions: _dependentOptions, ...option }) => option).find((option) => option.optionId === 'openai/gpt-6.1-sol'),
      { optionId: 'openai/gpt-6.1-sol', label: 'GPT-6.1 Sol', description: 'OpenCode\'s own description of this model.' });
    assertRetainedMenus(field, 104, ['opencode-default']);
  } finally {
    await harness.dispose();
  }
});
