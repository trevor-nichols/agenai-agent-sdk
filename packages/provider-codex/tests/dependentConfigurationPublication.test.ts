// ------------------------------------------------------------------------------------------------
//                dependentConfigurationPublication.test.ts - Publication of Codex's per-model effort wording and identities
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH, type AgentConfigurationCatalog } from '@agen-ai/agent-protocol';

import { codexSessionInput } from './support/codexHarness.js';
import { LATE, laterNamed } from './support/credentialLateNamed.js';
import { withPlantingInstance, type PlantingInstance, type PlantedAnswer } from './support/displayPlanting.js';
import { selectField } from './support/effectiveConfigurationInstance.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

type NativeModel = Readonly<{
  model: string;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts: readonly { reasoningEffort: string; description: string }[];
}>;

function modelList(...data: NativeModel[]): PlantedAnswer {
  return ({ id }) => ({ id, result: { data, nextCursor: null } });
}

function effortMenu(catalog: AgentConfigurationCatalog, model: string) {
  return selectField(catalog, 'model').options.find(({ optionId }) => optionId === model)?.dependentOptions?.[0];
}

async function withExplicitSession(
  codex: PlantingInstance,
  model: string,
  verify: (read: () => Promise<readonly AgentConfigurationCatalog[]>) => Promise<void>,
) {
  const configuration = codex.instance.configuration;
  assert.ok(configuration);
  await configuration.listConfiguration();
  const session = await codex.instance.adapter.createSession(codexSessionInput(codex, {
    configuration: codexTestConfiguration('publication-explicit', { model }),
  }));
  try {
    const sessionConfiguration = session.configuration;
    assert.equal(sessionConfiguration.kind, 'selectable');
    await verify(async () => [await configuration.listConfiguration(), await sessionConfiguration.listConfiguration()]);
  } finally {
    await session.close({ reason: 'other' });
  }
}

test('public nested IDs are verbatim and the display policy receives credential-masked wording once', async () => {
  const effortId = 'synthetic-effort-key-0123456789';
  const descriptionKey = 'synthetic-description-key-0123456789';
  const omittedWording = 'Hide this native wording';
  const observed: string[] = [];
  await withPlantingInstance({
    harnessLogin: true,
    extraSecretValues: [effortId, descriptionKey, 'reasoning_effort'],
    policy(value) {
      observed.push(value);
      return value === omittedWording ? undefined : `Shown ${value}`;
    },
    answers: { 'model/list': modelList(
      { model: 'current', isDefault: true, supportedReasoningEfforts: [] },
      { model: 'other', defaultReasoningEffort: effortId, supportedReasoningEfforts: [
        { reasoningEffort: effortId, description: `Uses ${descriptionKey} for longer runs` },
        { reasoningEffort: 'ordinary', description: omittedWording },
      ] },
    ) },
  }, (codex) => withExplicitSession(codex, 'other', async (read) => {
    for (const catalog of await read()) {
      assert.deepEqual(effortMenu(catalog, 'other'), {
        fieldKey: 'reasoning_effort',
        defaultOptionId: effortId,
        options: [
          { optionId: 'codex-default', label: 'Codex default ([REDACTED])', description: "Uses Codex's own default for this setting." },
          { optionId: 'ordinary', label: 'ordinary', description: '[REDACTED]' },
          { optionId: effortId, label: '[REDACTED]', description: 'Shown Uses [REDACTED] for longer runs' },
        ],
      });
    }
    assert.deepEqual(new Set(observed.filter((value) => value.includes('for longer runs'))), new Set(['Uses [REDACTED] for longer runs']));
  }));
});

test('a cached nested description is re-masked on instance and explicit session lists after credential discovery', async () => {
  const planted = laterNamed({
    harnessLogin: true, policy: true,
    answers: { 'model/list': modelList({ model: 'model', supportedReasoningEfforts: [
      { reasoningEffort: 'high', description: `Use ${LATE} on longer runs` },
    ] }) },
  });
  await withPlantingInstance(planted.input, (codex) => withExplicitSession(codex, 'model', async (read) => {
    const descriptions = (catalogs: readonly AgentConfigurationCatalog[]) => catalogs.map((catalog) =>
      effortMenu(catalog, 'model')?.options.find(({ optionId }) => optionId === 'high')?.description);
    const before = descriptions(await read());
    await planted.learn(codex);
    const after = descriptions(await read());
    assert.deepEqual(before, [`Use ${LATE} on longer runs`, `Use ${LATE} on longer runs`]);
    assert.deepEqual(after, ['Use [REDACTED] on longer runs', 'Use [REDACTED] on longer runs']);
  }));
});

test('flat and nested descriptions preserve a credential-like prefix at the fitted edge', async () => {
  const credential = 'abcdefghijklmnopqrstuvwxyz012345';
  const prefix = credential.slice(0, -1);
  const fitted = 'x'.repeat(AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH - prefix.length) + prefix;
  await withPlantingInstance({
    harnessLogin: true, policy: true, extraSecretValues: [credential],
    answers: { 'model/list': modelList({ model: 'model', isDefault: true, supportedReasoningEfforts: [
      { reasoningEffort: 'high', description: `${fitted}!` },
    ] }) },
  }, (codex) => withExplicitSession(codex, 'model', async (read) => {
    for (const catalog of await read()) {
      const flat = selectField(catalog, 'reasoning_effort').options.find(({ optionId }) => optionId === 'high');
      const nested = effortMenu(catalog, 'model')?.options.find(({ optionId }) => optionId === 'high');
      assert.equal(flat?.description, fitted, 'control: the flat description keeps the settled fitting edge');
      assert.equal(nested?.description, fitted);
    }
  }));
});
