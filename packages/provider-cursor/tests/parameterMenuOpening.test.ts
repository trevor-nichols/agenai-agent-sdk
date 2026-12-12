// ------------------------------------------------------------------------------------------------
//                parameterMenuOpening.test.ts - Opening checks against each Cursor model's own parameter menu
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentSessionId, safeParseAgentSessionConfigurationFor } from '@agen-ai/agent-protocol';
import { sessionInput } from './support.js';
import { admits, catalogModels, cursorWith, menu, opening, optionIds, selectField, SENTINEL } from './support/parameterMenus.js';

const lumen28 = (effort: string) => ({ model: 'lumen-2-8', 'model-param.effort': effort });

test("an opening refuses Lumen 2.8 with xhigh, which only the instance's union offers", async (t) => {
  const { catalog } = await cursorWith(t, catalogModels());
  // Controls: the flat effort field still offers xhigh, and Lumen 2.8 with one of its own efforts passes.
  assert.ok(optionIds(selectField(catalog, 'model-param.effort')).includes('xhigh'));
  assert.equal(admits(catalog, lumen28('high')), true);
  const result = safeParseAgentSessionConfigurationFor(catalog, opening(catalog, lumen28('xhigh')));
  assert.equal(result.success, false);
  assert.deepEqual(!result.success && result.issues.map(({ path }) => path), [['selections', 1, 'value', 'optionId']]);
});

test('control: Cursor itself refuses Lumen 2.8 with xhigh at opening, and sends Lumen 2.8 with high as chosen', async (t) => {
  const { instance, native, catalog } = await cursorWith(t, catalogModels());
  await assert.rejects(async () => instance.adapter.createSession({ ...sessionInput, configuration: opening(catalog, lumen28('xhigh')) }),
    /The chosen parameter is unavailable for this Cursor model\./u);
  assert.deepEqual(native.calls.create, []);
  const session = await instance.adapter.createSession({ ...sessionInput, configuration: opening(catalog, lumen28('high')) });
  assert.deepEqual(native.calls.create.map(({ model }) => model), [{ id: 'lumen-2-8', params: [{ id: 'effort', value: 'high' }] }]);
  await session.close({ reason: 'idle' });
});

// The instance's depth field takes the sentinel and the wide model's 99 values, so the cap omits both of the
// target's values, including one that sorts first.
const capped = [
  { id: 'auto', displayName: 'Auto' },
  { id: 'wide', displayName: 'Wide', parameters: [{ id: 'depth', displayName: 'Depth',
    values: Array.from({ length: 99 }, (_, index) => ({ value: `wide-${String(index).padStart(2, '0')}` })) }] },
  { id: 'target', displayName: 'Target', parameters: [{ id: 'depth', displayName: 'Depth',
    values: [{ value: 'a-early', displayName: 'Early' }, { value: 'zz-late', displayName: 'Late' }] }] },
];

test("an opening admits a target model's value that the instance's capped union omits", async (t) => {
  const { catalog } = await cursorWith(t, capped);
  const depth = optionIds(selectField(catalog, 'model-param.depth'));
  // Controls: the flat field is full without the target's values, so cursor-default, which falls back to it, refuses them.
  assert.equal(depth.length, 100);
  assert.equal(depth.includes('a-early') || depth.includes('zz-late'), false);
  assert.equal(admits(catalog, { model: 'cursor-default', 'model-param.depth': 'a-early' }), false);
  assert.equal(admits(catalog, { model: 'target', 'model-param.depth': 'a-early' }), true);
  assert.deepEqual(menu(catalog, 'target', 'depth'), {
    fieldKey: 'model-param.depth', options: [{ optionId: 'a-early', label: 'Early' }, SENTINEL, { optionId: 'zz-late', label: 'Late' }],
  });
  assert.equal(menu(catalog, 'wide', 'depth')?.options.length, 100);
});

test('control: Cursor already opens the target model with a value its capped union omits', async (t) => {
  const { instance, native, catalog } = await cursorWith(t, capped);
  const session = await instance.adapter.createSession({ ...sessionInput, sessionId: parseAgentSessionId('session:capped'),
    configuration: opening(catalog, { model: 'target', 'model-param.depth': 'a-early' }) });
  assert.deepEqual(native.calls.create.map(({ model }) => model), [{ id: 'target', params: [{ id: 'depth', value: 'a-early' }] }]);
  await session.close({ reason: 'idle' });
});
