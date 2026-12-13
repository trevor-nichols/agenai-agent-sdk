// ------------------------------------------------------------------------------------------------
//                variantJobs.test.ts - One settings job normalizes each model pair against its own catalog read (EP-20261205-001 D1, D7; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeSessionSelections } from '../src/node/configurationCatalog.js';
import type { OpenCodeEffectiveSettings, OpenCodeListedModel } from '../src/node/effectiveSettings.js';
import { openCodeBackgroundWrites } from '../src/node/joinedCalls.js';
import type { OpenCodeModelRef, OpenCodeSetting, OpenCodeSettingState } from '../src/node/settingOwnership.js';
import { createOpenCodeSettingsJobs, type Kind, type OpenCodeSettingsJob } from '../src/node/settingsJobs.js';

const SESSION = 'ses_variant_jobs';
const row = (ref: string, variants: readonly string[], complete = true): OpenCodeListedModel => ({ ref, providerID: ref.split('/')[0]!,
  id: ref.split('/')[1]!, label: ref, variants, variantsComplete: complete, imageInput: false } as never);
const effective = (models: readonly OpenCodeListedModel[], extra: Partial<OpenCodeEffectiveSettings> = {}) => ({ agents: [], models, ...extra }) as OpenCodeEffectiveSettings;
const ref = (model: string, variant: string): OpenCodeModelRef => ({ providerID: model.split('/')[0]!, id: model.split('/')[1]!, variant });
const TERRA = 'openai/terra';

/** A job over a session OpenCode holds as `held`, recording each write and each omission the job hands its operation. */
function scripted(held: { model?: OpenCodeModelRef } = {}, states: Record<OpenCodeSetting, OpenCodeSettingState> = { agent: {}, model: {} }) {
  const writes: unknown[] = [];
  const omitted: unknown[] = [];
  const client = { request: async (request: { method: string; body?: { model?: OpenCodeModelRef } }) => {
    if (request.method === 'GET') return { data: { id: SESSION, ...(held.model ? { model: held.model } : {}) } } as never;
    writes.push(request.body!.model);
    held.model = request.body!.model;
    return undefined as never;
  } };
  const jobs = createOpenCodeSettingsJobs(SESSION, { shared: false, states, notice: () => undefined, confirmed: () => undefined, closing: () => false });
  const run = (kind: Kind, read: OpenCodeEffectiveSettings, selections?: OpenCodeSessionSelections, extra: Partial<OpenCodeSettingsJob> = {}) =>
    jobs.run(kind, { client, effective: read, owner: openCodeBackgroundWrites, omitted: (omission: unknown) => { omitted.push(omission); }, ...extra } as never, selections);
  return { writes, omitted, states, run };
}
const choose = (model: string, variant?: string): OpenCodeSessionSelections => new Map([['model', model], ...(variant ? [['variant', variant] as const] : [])]);

test('a variant the target\'s complete row lacks is written as default and handed to the operation; a listed one is written as chosen', async () => {
  const lacking = scripted();
  await lacking.run('turn', effective([row(TERRA, ['high'])]), choose(TERRA, 'none'));
  assert.deepEqual([lacking.writes, lacking.omitted], [[ref(TERRA, 'default')], [{ model: TERRA, variant: 'none', origin: 'choice' }]]);
  const listed = scripted();
  await listed.run('turn', effective([row(TERRA, ['high', 'none'])]), choose(TERRA, 'none'));
  assert.deepEqual([listed.writes, listed.omitted], [[ref(TERRA, 'none')], []]);
});

test('an empty complete row is a known menu; a row found only as the same read\'s default model is known too', async () => {
  const empty = scripted();
  await empty.run('turn', effective([row(TERRA, [])]), choose(TERRA, 'none'));
  const fallback = scripted();
  await fallback.run('turn', effective([row('openai/other', ['none'])], { defaultModel: row(TERRA, ['high']) }), choose(TERRA, 'none'));
  assert.deepEqual([empty.writes, fallback.writes], [[ref(TERRA, 'default')], [ref(TERRA, 'default')]]);
});

test('controls: an incomplete row, an unlisted model and a read whose model listing went unread leave the menu unknown, and the pair as today',
  async () => {
  const cases = [effective([row(TERRA, ['high'], false)]), effective([row('openai/other', ['high'])]),
    effective([], { defaultModel: row(TERRA, ['high']), unread: ['models'] })];
  for (const read of cases) {
    const job = scripted();
    await job.run('turn', read, choose(TERRA, 'none'));
    assert.deepEqual([job.writes, job.omitted], [[ref(TERRA, 'none')], []], JSON.stringify(read));
  }
});

test('OpenCode\'s default variant and an absent one are no candidates: never checked, never handed on', async () => {
  for (const variant of [undefined, 'opencode-default']) {
    const job = scripted();
    await job.run('turn', effective([row(TERRA, [])]), choose(TERRA, variant));
    assert.deepEqual([job.writes, job.omitted], [[ref(TERRA, 'default')], []]);
  }
});

test('a selected variant the target lacks fails the selection before any write; re-selecting the current one writes nothing and accepts nothing', async () => {
  const fresh = scripted();
  await assert.rejects(fresh.run('select', effective([row(TERRA, ['high'])]), choose(TERRA, 'none'), { selected: { key: 'variant', reselected: false } } as never),
    { reasonCode: 'opencode_variant_not_offered' });
  const kept = scripted({ model: ref(TERRA, 'default') }, { agent: {}, model: { choice: ref(TERRA, 'default') } });
  const ran = await kept.run('select', effective([row(TERRA, ['high'])]), choose(TERRA, 'none'), { selected: { key: 'variant', reselected: true } } as never);
  assert.deepEqual([fresh.writes, kept.writes, kept.omitted, ran.outcome, kept.states.model.choice], [[], [], [], 'reported', ref(TERRA, 'default')]);
});

test('a model selection carrying a variant its target lacks is normalized, never refused: only the selected field reaches the exception', async () => {
  const job = scripted();
  await job.run('select', effective([row(TERRA, ['high'])]), choose(TERRA, 'none'), { selected: { key: 'model', reselected: false } } as never);
  assert.deepEqual([job.writes, job.omitted, job.states.model.choice], [[ref(TERRA, 'default')], [{ model: TERRA, variant: 'none', origin: 'choice' }], ref(TERRA, 'none')]);
});

const found = () => ({ agent: {}, model: { ours: ref('openai/sol', 'default'), found: { value: ref(TERRA, 'none') } } });
const omitted = (origin: string, interval: number) => ({ model: TERRA, variant: 'none', origin, interval });

test('a put-back of a found pair whose variant the read no longer lists writes its model with default; a turn that repairs to it is a '
  + 'restore too, and one that finds it held only re-asserts it', async () => {
  const job = scripted({ model: ref('openai/sol', 'default') }, found());
  const ran = await job.run('restore', effective([row(TERRA, ['high'])]));
  const repair = scripted({ model: ref('openai/sol', 'default') }, found());
  await repair.run('turn', effective([row(TERRA, ['high'])]));
  const held = scripted({ model: ref(TERRA, 'default') }, { agent: {}, model: { ours: ref(TERRA, 'default'), found: { value: ref(TERRA, 'none') } } });
  await held.run('turn', effective([row(TERRA, ['high'])]));
  assert.deepEqual([ran.outcome, job.writes, job.omitted, repair.writes, repair.omitted, held.writes, held.omitted],
    ['reported', [ref(TERRA, 'default')], [omitted('restore', 0)], [ref(TERRA, 'default')], [omitted('restore', 0)], [], [omitted('reassert', 0)]]);
});

test('each return of the model to OpenCode default begins a new interval for the put-back it re-asserts', async () => {
  const states = { agent: {}, model: { ...found().model, choice: ref('openai/sol', 'default') } };
  const job = scripted({ model: ref('openai/sol', 'default') }, states);
  const read = effective([row(TERRA, ['high']), row('openai/sol', ['high'])]);
  const toDefault = () => job.run('select', read, new Map([['model', 'opencode-default']]), { selected: { key: 'model', reselected: false } } as never);
  await toDefault();
  await job.run('turn', read);
  await job.run('select', read, choose('openai/sol'), { selected: { key: 'model', reselected: false } } as never);
  await toDefault();
  await job.run('turn', read);
  assert.deepEqual([job.writes, job.omitted], [[ref(TERRA, 'default'), ref('openai/sol', 'default'), ref(TERRA, 'default')],
    [omitted('restore', 1), omitted('reassert', 1), omitted('restore', 2), omitted('reassert', 2)]]);
});
