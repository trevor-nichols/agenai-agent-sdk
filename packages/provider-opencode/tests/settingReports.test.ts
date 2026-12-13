// ------------------------------------------------------------------------------------------------
//                settingReports.test.ts - A session's agent and model as OpenCode reports them, by its own id rule (review 22, general P1)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { assertOpenCodeSessionTakesImages } from '../src/node/inputCapability.js';
import { OPENCODE_UNREADABLE } from '../src/node/settingOwnership.js';
import { parseOpenCodeSessionState } from '../src/node/settingReports.js';
import { createOpenCodeHarness } from './support/harness.js';

test('a session read holds any string OpenCode reports, nothing for a setting it holds none of, and unreadable for one in another form', () => {
  const model = { providerID: 'opénai', id: 'gpt 6 sol', variant: 'élevé' };
  assert.deepEqual(parseOpenCodeSessionState({ data: { agent: 'révision', model } } as never), { agent: 'révision', model });
  assert.deepEqual(parseOpenCodeSessionState({ data: { id: 'ses', agent: null } } as never), {});
  assert.deepEqual(parseOpenCodeSessionState({ data: { agent: { id: 'révision' }, model: { providerID: 'openai' } } } as never),
    { agent: OPENCODE_UNREADABLE, model: OPENCODE_UNREADABLE });
  assert.deepEqual(parseOpenCodeSessionState({ data: { model: { providerID: 'openai', id: 'sol', variant: 3 } } } as never), { model: OPENCODE_UNREADABLE });
});

test('the catalog lists every agent by OpenCode\'s rule and offers those the Agent Protocol carries as an option id', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [[]], extraAgents: [{ id: 'révision', name: 'Révision', mode: 'primary' },
    { id: ' padded', name: 'Padded', mode: 'primary' }, { id: 'two words', name: 'Two words', mode: 'primary' }] });
  try {
    const session = await harness.createSession();
    const catalog = await (session as unknown as { configuration: { listConfiguration(): Promise<{ fields: { key: string; options: { optionId: string }[] }[] }> } })
      .configuration.listConfiguration();
    const offered = catalog.fields.find((field) => field.key === 'agent')!.options.map((option) => option.optionId);
    assert.deepEqual([offered.includes('révision'), offered.includes('two words'), offered.includes(' padded')], [true, true, false]);
  } finally {
    await harness.dispose();
  }
});

test('an image turn on a session whose model OpenCode reports unreadable is left to OpenCode, never judged by its default model', async () => {
  const client = { request: async () => ({ data: { model: { providerID: 'openai' } } }) } as never;
  const effective = { agents: [], models: [], defaultModel: { ref: 'openai/sol', providerID: 'openai', id: 'sol', label: 'Sol', imageInput: false } } as never;
  await assertOpenCodeSessionTakesImages({ client }, 'ses', effective);
});
