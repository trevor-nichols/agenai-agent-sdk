// ------------------------------------------------------------------------------------------------
//                configurationEffortOpening.test.ts - Opening and switching with a model's own efforts (D5, D6)
// ------------------------------------------------------------------------------------------------
// The variants take `xhigh` out of Claude's default row, so the instance catalog's effort field, which lists
// the default row's levels, offers no `xhigh`, while `opus` does.

import assert from 'node:assert/strict';
import test from 'node:test';

import { findConfigurationDependentOptionsIssue } from '@agen-ai/agent-runtime/testing';

import {
  admits, effortEntry, effortMenu, listInstance, opening, openSession, optionIds, RECORDED_LEVELS, selectField, withModels, withoutXhigh,
} from './support/effortMenus.js';
import { openTestInstance } from './support/harness.js';

const NARROWED = ['high', 'low', 'max', 'medium'];
/** Claude Code's settings writes, without its reads. */
const writes = (controls: readonly { action: string; args: readonly unknown[] }[]) =>
  controls.filter((control) => control.action === 'setModel' || control.action === 'applyFlagSettings');

test("an opening may pair opus with xhigh although Claude's default row offers no xhigh", async (t) => {
  const { instance } = await openTestInstance(t, [withModels(withoutXhigh('default'))]);
  const catalog = await listInstance(instance);
  // Controls: the effort field still describes the default row, which still refuses xhigh.
  assert.deepEqual(optionIds(selectField(catalog, 'effort')), ['claude-default', ...NARROWED]);
  assert.equal(admits(catalog, { effort: 'xhigh', model: 'default' }), false);
  assert.deepEqual(effortEntry(catalog, 'default'), effortMenu(NARROWED));
  assert.equal(admits(catalog, { effort: 'xhigh', model: 'opus' }), true);
});

test('opening on opus with xhigh hands Claude Code both', async (t) => {
  const variant = withModels(withoutXhigh('default'));
  const { instance, sdk, directory } = await openTestInstance(t, [variant, variant]);
  const { session } = await openSession(instance, directory, opening(await listInstance(instance), { effort: 'xhigh', model: 'opus' }));
  // Control: the driver already forwards an opening's pair, as the mapper sends each id verbatim.
  assert.equal(sdk.received.options[1]!.model, 'opus');
  assert.equal(sdk.received.options[1]!.effort, 'xhigh');
  await session.close({ reason: 'shutdown' });
});

test('a session opened on opus passes the list-time check with its model carrying its menu', async (t) => {
  const variant = withModels(withoutXhigh('default'));
  const { instance, directory } = await openTestInstance(t, [variant, variant]);
  const { session, port } = await openSession(instance, directory, opening(await listInstance(instance), { model: 'opus' }));
  const catalog = await port.listConfiguration();
  // Witness: the current model carries its menu, so the check compares it with the effort field.
  assert.equal(selectField(catalog, 'model').currentValue, 'opus');
  assert.deepEqual(effortEntry(catalog, 'opus'), effortMenu(RECORDED_LEVELS));
  assert.equal(findConfigurationDependentOptionsIssue(catalog), undefined);
  await session.close({ reason: 'shutdown' });
});

test('switching opus to sonnet writes only the model and keeps xhigh, which sonnet\'s re-listed menu lacks', async (t) => {
  const variant = withModels(withoutXhigh('default', 'sonnet'));
  const { instance, sdk, directory } = await openTestInstance(t, [variant, variant]);
  const { session, port } = await openSession(instance, directory, opening(await listInstance(instance), { effort: 'xhigh', model: 'opus' }));
  const listed = await port.listConfiguration();
  const sent = sdk.received.controls.length;
  const switched = await port.applyConfigurationSelection({ selection: { key: 'model', expectedCatalogRevision: listed.revision,
    expectedFieldRevision: selectField(listed, 'model').revision, value: { fieldKind: 'single_select', optionId: 'sonnet' } } });
  assert.equal(switched.status, 'completed');
  const relisted = await port.listConfiguration();
  // Controls: the switch sends Claude Code the model alone, and the member's effort stays selected and offered.
  assert.deepEqual(writes(sdk.received.controls.slice(sent)), [{ action: 'setModel', args: ['sonnet'] }]);
  assert.equal(selectField(relisted, 'effort').currentValue, 'xhigh');
  assert.ok(optionIds(selectField(relisted, 'effort')).includes('xhigh'));
  assert.deepEqual(effortEntry(relisted, 'sonnet'), effortMenu(NARROWED));
  await session.close({ reason: 'shutdown' });
});
