// ------------------------------------------------------------------------------------------------
//                displayCatalog.test.ts - Codex model and effort text in the configuration catalog passes the display policy once - Dependencies: fixesProbedInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexCatalogConfiguration } from './support/testConfiguration.js';
import { applySelection, codexInstance, currentValue, openSession, optionIds, runTurn } from './support/effectiveConfigurationInstance.js';
import { createProbedCodexInstance } from './support/fixesProbedInstance.js';

const SEEN = '·';
/** Marks each Codex text it is shown; a second pass shows as two marks, a bypass as none. */
const markingPolicy: ProviderDisplayPolicy = (value, { kind }) => (kind === 'identity' ? value : `${value}${SEEN}`);
const identityPolicy: ProviderDisplayPolicy = (value) => value;

const MODEL_LIST = {
  data: [{
    id: 'probe-model', model: 'probe-model', displayName: 'Probe Model', description: 'Probe model description.', hidden: false,
    isDefault: true, defaultReasoningEffort: 'probe-default-effort', supportedReasoningEfforts: [
      { reasoningEffort: 'probe-default-effort', description: 'Default effort description.' },
      { reasoningEffort: 'probe-other-effort', description: 'Other effort description.' },
    ],
  }],
  nextCursor: null,
};
const CONFIG_READ = {
  config: { approval_policy: null, approvals_reviewer: null, model: null, model_reasoning_effort: 'probe-configured-effort', sandbox_mode: null },
  origins: {},
};

async function listCatalog(policy: ProviderDisplayPolicy | undefined): Promise<AgentConfigurationCatalog> {
  const harness = await createProbedCodexInstance({
    session: () => createScriptedCodexProcess([], () => undefined),
    probeAnswers: { 'model/list': MODEL_LIST, 'config/read': CONFIG_READ },
    ...(policy === undefined ? {} : { options: { displayPolicy: policy } }),
  });
  try {
    return await harness.instance.configuration!.listConfiguration();
  } finally {
    await harness.dispose();
  }
}

const options = (catalog: AgentConfigurationCatalog, key: string) => {
  const field = catalog.fields.find((candidate) => candidate.key === key);
  return field?.fieldKind === 'single_select' ? field.options : undefined;
};
const MODEL_DEFAULT = "Uses Codex's own default for this setting.";
const CONFIGURED = "Uses the user's own Codex configuration for this setting.";

test("model names and descriptions pass the policy once, and configured identifiers stay verbatim", async () => {
  const catalog = await listCatalog(markingPolicy);
  assert.deepEqual(options(catalog, 'model')?.map(({ optionId, label, description }) => ({ optionId, label, description })), [
    { optionId: 'codex-default', label: `Codex default (Probe Model${SEEN})`, description: MODEL_DEFAULT },
    { optionId: 'probe-model', label: `Probe Model${SEEN}`, description: `Probe model description.${SEEN}` },
  ]);
  assert.deepEqual(options(catalog, 'reasoning_effort'), [
    { optionId: 'codex-default', label: `Codex default (probe-configured-effort)`, description: CONFIGURED },
    { optionId: 'probe-default-effort', label: `probe-default-effort`, description: `Default effort description.${SEEN}` },
    { optionId: 'probe-other-effort', label: `probe-other-effort`, description: `Other effort description.${SEEN}` },
  ]);
  const own = catalog.fields.flatMap((field) => [field.key, field.label, field.description ?? '', String(field.currentValue ?? '')]);
  assert.deepEqual(own.filter((text) => text.includes(SEEN)), []);
});

test('without a policy, or with one that changes nothing, the catalog shows Codex model and effort text as Codex wrote it', async () => {
  const raw = await listCatalog(undefined);
  assert.deepEqual(options(raw, 'reasoning_effort'), [
    { optionId: 'codex-default', label: 'Codex default (probe-configured-effort)', description: CONFIGURED },
    { optionId: 'probe-default-effort', label: 'probe-default-effort', description: 'Default effort description.' },
    { optionId: 'probe-other-effort', label: 'probe-other-effort', description: 'Other effort description.' },
  ]);
  assert.deepEqual(await listCatalog(identityPolicy), raw);
});

test('omitting or throwing on catalog labels leaves every recorded option listed and selectable', async (t) => {
  const fixture = await codexInstance(t, 'unset');
  const keys = fixture.catalog.fields.map(({ key }) => key);
  const expected = keys.map((key) => [key, optionIds(fixture.catalog, key)] as const);
  const nativeOptions = new Set(expected.flatMap(([, ids]) => ids));
  for (const model of CODEX_EFFECTIVE_CONFIGURATION.modelList.data) {
    for (const { reasoningEffort } of model.supportedReasoningEfforts) nativeOptions.add(reasoningEffort);
  }

  for (const failure of ['omit', 'throw'] as const) {
    await t.test(failure, async (t) => {
      const seen: { value: string; kind: string }[] = [];
      const guarded = await codexInstance(t, 'unset', undefined, { displayPolicy: (value, { kind }) => {
        seen.push({ value, kind });
        if (failure === 'throw') throw new Error('Display unavailable.');
        return undefined;
      } });
      assert.deepEqual(keys.map((key) => [key, optionIds(guarded.catalog, key)]), expected);
      assert.deepEqual(options(guarded.catalog, 'model')?.filter(({ optionId }) => optionId !== 'codex-default')
        .map(({ label }) => label), CODEX_EFFECTIVE_CONFIGURATION.modelList.data.map(() => '[REDACTED]'));
      const session = await openSession(guarded, codexCatalogConfiguration(guarded.catalog, 'hostile-catalog'), failure);
      try {
        assert.equal(session.configuration.kind, 'selectable');
        if (session.configuration.kind !== 'selectable') throw new Error('The catalog is not selectable.');
        const read = session.configuration.listConfiguration;
        const select = async (key: string, id: string) => {
          await applySelection(session, key, id);
          assert.equal(currentValue(await read(), key), id);
        };
        let choices = 0;
        for (const [key, ids] of expected) {
          for (const id of ids) {
            await select(key, id);
            choices += 1;
          }
          await select(key, 'codex-default');
        }
        let efforts = 0;
        for (const model of CODEX_EFFECTIVE_CONFIGURATION.modelList.data) {
          await select('model', model.model);
          const ids = ['codex-default', ...model.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort)].sort();
          assert.deepEqual(optionIds(await read(), 'reasoning_effort'), ids);
          for (const id of ids) {
            await select('reasoning_effort', id);
            efforts += 1;
          }
          await select('reasoning_effort', 'codex-default');
        }
        assert.deepEqual([choices, efforts], [31, 59]);
        assert.ok((await runTurn(session, failure)).some((event) => event.type === 'turn.completed'));
      } finally {
        await session.close({ reason: 'other' });
      }
      assert.ok(seen.length > 0);
      assert.deepEqual(seen.filter(({ value, kind }) => kind !== 'display' || nativeOptions.has(value)), []);
    });
  }
});
