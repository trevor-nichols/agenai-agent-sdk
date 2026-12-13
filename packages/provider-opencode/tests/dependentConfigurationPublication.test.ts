// ------------------------------------------------------------------------------------------------
//                dependentConfigurationPublication.test.ts - Display and credential handling for OpenCode variant menus
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { AgentConfigurationCatalog } from '@agen-ai/agent-protocol';

import { createOpenCodeConfigurationCatalog } from '../src/node/configurationCatalog.js';
import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { createOpenCodeDisplay } from '../src/node/displayText.js';
import { parseOpenCodeModel } from '../src/node/effectiveSettings.js';
import { openCodeHoldsFitted, openCodeRecheckBuilt } from '../src/node/fittedPositions.js';
import { guardOpenCodeInstance } from '../src/node/instanceBoundary.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { decodeOpenCodeNative } from '../src/node/raw.js';
import { openCodeRecordingPath } from '../src/testing/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_KEY } from './support/harness.js';
import { assertLiveDependentOptions } from './support/liveDependentOptions.js';
import { plantingFetch } from './support/planting.js';
import { bracketingPolicy } from './support/policies.js';

const TERRA = 'openai/gpt-6.1-terra';

function option(catalog: AgentConfigurationCatalog, key: string, id: string) {
  const field = catalog.fields.find((field) => field.key === key);
  assert.ok(field?.fieldKind === 'single_select');
  return field.options.find(({ optionId }) => optionId === id);
}

test('live catalog witness counts recorded explicit models with variant menus, including zero', (t) => {
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }));
  t.after(() => guard.dispose());
  const display = createOpenCodeDisplay(guard);
  const recording = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')) as { models: { data: unknown[] } };
  const models = recording.models.data.flatMap((row) => parseOpenCodeModel(decodeOpenCodeNative(JSON.stringify(row)), display) ?? []);
  const catalog = createOpenCodeConfigurationCatalog({ display, effective: { agents: [], models } });
  const withoutMenus = { ...catalog, fields: catalog.fields.map((field) =>
    field.key === 'model' && field.fieldKind === 'single_select'
      ? { ...field, options: field.options.map(({ dependentOptions: _menus, ...option }) => option) } : field) };
  const reports: string[] = [];
  const reporter = { diagnostic: (message: string) => { reports.push(message); } };
  assertLiveDependentOptions(reporter, catalog);
  assertLiveDependentOptions(reporter, withoutMenus);
  assert.deepEqual(reports, [
    'dependent options catalog: {"ran":true,"validated":true,"qualifyingModelOptions":6}',
    'dependent options catalog: {"ran":true,"validated":true,"qualifyingModelOptions":0}',
  ]);
});

test('per-model variant and sentinel wording passes the display policy once', async (t) => {
  const harness = await createOpenCodeHarness({ events: [] }, { options: { displayPolicy: bracketingPolicy } });
  t.after(harness.dispose);
  const catalog = await harness.instance.configuration!.listConfiguration();
  // Controls: flat native labels and the composed model sentinel still preserve their fitted wording.
  assert.equal(option(catalog, 'variant', 'high')?.label, '⟦high⟧');
  assert.equal(option(catalog, 'model', 'opencode-default')?.label, 'OpenCode default (⟦GPT-6.2 Sol⟧)');
  const entry = option(catalog, 'model', TERRA)?.dependentOptions?.[0];
  assert.equal(entry?.fieldKey, 'variant');
  assert.deepEqual(entry.options.find(({ optionId }) => optionId === 'high'), { optionId: 'high', label: '⟦high⟧' });
  assert.deepEqual(entry.options.find(({ optionId }) => optionId === 'opencode-default'), {
    optionId: 'opencode-default', label: '⟦OpenCode default⟧',
    description: "⟦OpenCode chooses this setting from the user's OpenCode configuration or its own defaults.⟧",
  });
});

test('a noncurrent variant publishes its native identity verbatim and masks its label', async (t) => {
  const id = `custom-${OPENCODE_TEST_KEY}`;
  const fetch = plantingFetch((path, body) => {
    if (!path.endsWith('/api/model')) return body;
    const { data } = body as { data: { id: string; variants: { id: string }[] }[] };
    return { data: data.map((row) => row.id === 'gpt-6.1-terra' ? { ...row, variants: [...row.variants, { id }] } : row) };
  });
  const harness = await createOpenCodeHarness({ events: [] }, { options: { fetch } });
  t.after(harness.dispose);
  const catalog = await harness.instance.configuration!.listConfiguration();
  // Control: the noncurrent model's variant is outside the flat field.
  assert.equal(option(catalog, 'variant', id), undefined);
  assert.deepEqual(option(catalog, 'model', TERRA)?.dependentOptions?.[0]?.options.find(({ optionId }) => optionId === id),
    { optionId: id, label: 'custom-[REDACTED]' });
});

test('an instance catalog refits a model label after learning a saved credential during publication', { timeout: 30_000 }, async (t) => {
  const key = 'kx7q9';
  const label = `${key} ${'x'.repeat(190)}`;
  const id = 'openai/catalog-model';
  const readEntered = Promise.withResolvers<void>();
  const releaseAccount = Promise.withResolvers<void>();
  let now = new Date('2026-01-01T00:00:00Z');
  let rotating = false;
  const harness = await createOpenCodeHarness({ events: [] }, {
    driverConfiguration: { credentials: 'harness-login' },
    options: {
      now: () => now,
      fetch: async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
        if (path === '/api/model') {
          return Response.json({ data: [{ providerID: 'openai', id: 'catalog-model', name: label, variants: [{ id: 'medium' }] }] });
        }
        if (path === '/api/credential' && rotating) {
          readEntered.resolve();
          await releaseAccount.promise;
          return Response.json({ data: [{ id: 'cred_catalog', integrationID: 'openai', label: 'Catalog account', active: true,
            value: { type: 'key', key } }] });
        }
        return fetch(input, init);
      },
      displayPolicy: (value, { field }) => {
        if (rotating && field === 'display' && value === 'Agent') releaseAccount.resolve();
        return value;
      },
    },
  });
  t.after(harness.dispose);
  const list = () => harness.instance.configuration!.listConfiguration();
  assert.equal(option(await list(), 'model', id)?.label, label);

  now = new Date('2026-01-01T00:02:00Z');
  rotating = true;
  // Hold the account response until the next listing is publishing the cached catalog.
  const refresh = Promise.resolve(harness.instance.authenticationState!.read());
  try {
    await Promise.race([readEntered.promise, refresh.then(() => assert.fail('The account read was not entered.'))]);
    const published = option(await list(), 'model', id);
    assert.equal(published?.label, `[REDACTED] ${'x'.repeat(189)}`);
    assert.deepEqual(published?.dependentOptions?.[0]?.options.find(({ optionId }) => optionId === 'medium'),
      { optionId: 'medium', label: 'medium' });
  } finally {
    releaseAccount.resolve();
    await refresh;
  }
});

test('instance republication masks a variant label learned as a credential during refresh', async (t) => {
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), [],
    { refreshWaitMs: 5_000 });
  const refresh = Promise.withResolvers<void>();
  t.after(() => { refresh.resolve(); guard.dispose(); });
  guard.refreshing(refresh.promise);
  const id = 'custom-docs-token-value-0123';
  const display = createOpenCodeDisplay(guard);
  const row = decodeOpenCodeNative(JSON.stringify({ providerID: 'openai', id: 'gpt-6.1-terra', variants: [{ id }] }));
  const model = parseOpenCodeModel(row, display);
  assert.ok(model);
  const catalog = createOpenCodeConfigurationCatalog({ display, effective: { agents: [], models: [model] } });
  const variant = (catalog: AgentConfigurationCatalog) =>
    option(catalog, 'model', TERRA)?.dependentOptions?.[0]?.options.find(({ optionId }) => optionId === id);
  const instance = guardOpenCodeInstance({ configuration: { listConfiguration: async () => catalog } } as never, guard,
    (value, name) => name === 'listConfiguration' ? openCodeRecheckBuilt(value, guard.recheck) : value, openCodeHoldsFitted);

  const listed = instance.configuration!.listConfiguration();
  guard.addServerPassword('docs-token-value-0123');
  refresh.resolve();
  assert.deepEqual(variant(catalog), { optionId: id, label: id });
  assert.deepEqual(variant(await listed), { optionId: id, label: 'custom-[REDACTED]' });
});
