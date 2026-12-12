// ------------------------------------------------------------------------------------------------
//                parameterMenuCompleteness.test.ts - Which Cursor rows prove a menu, and which default they advertise
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionInput, selected } from './support.js';
import {
  catalogModels, cursorInstance, cursorWith, menuShapes, selectField, variant, withParameter, type CursorModelRow,
} from './support/parameterMenus.js';

const lumen = catalogModels().find(({ id }) => id === 'lumen-3-2')!;
const NONE = ['cursor-default'];
const CONTEXT = ['1m', '300k', 'cursor-default', 'default=1m'];
const EFFORT = ['cursor-default', 'high', 'low', 'max', 'medium', 'xhigh'];
const FAST = ['cursor-default', 'false', 'true', 'default=false'];
const UNNAMED_FIELDS = { reasoning: NONE, reasoning_effort: NONE, thinking: NONE };
/** Lumen 3.2's own menus with its effort menu as given, or absent, and sentinel-only menus for the whole catalog's other fields. */
const lumenShapes = (effort?: readonly string[], whole = false) => ({
  context: CONTEXT, ...(effort ? { effort } : {}), fast: FAST, ...(whole ? UNNAMED_FIELDS : {}),
});
const effortValues = (values: unknown) => ({ parameters: withParameter(lumen, 'effort', values) });
const lumenEffort = (lumen.parameters as { id: string; values: unknown[] }[]).find(({ id }) => id === 'effort')!.values;

test('a well-formed parameter list proves absence, while a missing or malformed one proves nothing', async (t) => {
  const rows: CursorModelRow[] = [
    ...catalogModels(),
    variant('harbor-listed-empty', 'harbor-3', { parameters: [] }),
    variant('harbor-listed-object', 'harbor-3', { parameters: {} }),
    variant('lumen-identified', 'lumen-3-2'),
    variant('lumen-unnamed-row', 'lumen-3-2', { parameters: [...(lumen.parameters as unknown[]), { displayName: 'Orphan', values: [] }] }),
    variant('lumen-null-row', 'lumen-3-2', { parameters: [...(lumen.parameters as unknown[]), null] }),
  ];
  const { catalog } = await cursorWith(t, rows);
  const allNone = { context: NONE, effort: NONE, fast: NONE, ...UNNAMED_FIELDS };
  assert.deepEqual(menuShapes(catalog, 'harbor-listed-empty'), allNone);
  assert.deepEqual(menuShapes(catalog, 'lumen-identified'), lumenShapes(EFFORT.concat('default=medium'), true));
  // Controls beside the siblings above: no list, a non-array list or an unnamed parameter row leave the model unknown.
  assert.deepEqual(menuShapes(catalog, 'harbor-3'), {});
  assert.deepEqual(menuShapes(catalog, 'harbor-listed-object'), {});
  assert.deepEqual(menuShapes(catalog, 'lumen-unnamed-row'), {});
  assert.deepEqual(menuShapes(catalog, 'lumen-null-row'), {});
});

test('a model option carries menus only from its own row, never from Auto, a repeated ID or an earlier alias', async (t) => {
  const effort = (value: string) => [{ id: 'effort', displayName: 'Effort', values: [{ value, displayName: value }] }];
  const { catalog } = await cursorWith(t, [
    { id: 'default', displayName: 'Auto', aliases: ['auto'], parameters: effort('low') },
    { id: 'auto', displayName: 'Literal auto', parameters: effort('low') },
    { id: 'shadow', displayName: 'Shadow', aliases: ['target'], parameters: effort('low') },
    { id: 'target', displayName: 'Target', parameters: effort('high') },
    { id: 'twin', displayName: 'Twin', parameters: effort('low') },
    { id: 'twin', displayName: 'Twin', parameters: effort('high') },
  ]);
  assert.deepEqual(menuShapes(catalog, 'shadow'), { effort: ['cursor-default', 'low'] });
  // Controls beside that sibling: each of these options would select another row than its own.
  for (const model of ['cursor-default', 'auto', 'target', 'twin']) assert.deepEqual(menuShapes(catalog, model), {}, model);
});

test('menus name only the 98 parameter fields the catalog publishes', async (t) => {
  const parameters = Array.from({ length: 100 }, (_, index) => ({ id: `p${String(index).padStart(3, '0')}`, values: [{ value: 'on' }] }));
  const { catalog } = await cursorWith(t, [{ id: 'auto', displayName: 'Auto' }, { id: 'broad', displayName: 'Broad', parameters }]);
  const published = catalog.fields.flatMap(({ key }) => key.startsWith('model-param.') ? [key] : []);
  // Control: the flat fields stop at 98.
  assert.equal(published.length, 98);
  assert.deepEqual(Object.keys(menuShapes(catalog, 'broad')).map((id) => `model-param.${id}`), published);
});

test('a malformed, empty, reserved or repeated menu affects only its own field', async (t) => {
  const rows: CursorModelRow[] = [
    { id: 'auto', displayName: 'Auto' },
    variant('lumen-values-missing', 'lumen-3-2', { parameters: withParameter(lumen, 'effort', ({ values: _values, ...rest }: CursorModelRow) => rest) }),
    variant('lumen-values-object', 'lumen-3-2', effortValues({ low: 'Low' })),
    variant('lumen-value-number', 'lumen-3-2', effortValues([...lumenEffort, { value: 7 }])),
    variant('lumen-value-empty', 'lumen-3-2', effortValues([...lumenEffort, { value: '' }])),
    variant('lumen-value-null', 'lumen-3-2', effortValues([...lumenEffort, null])),
    variant('lumen-value-reserved', 'lumen-3-2', effortValues([...lumenEffort, { value: 'cursor-default', displayName: 'Default' }])),
    variant('lumen-value-repeated', 'lumen-3-2', effortValues([...lumenEffort, { value: 'low', displayName: 'Low again' }])),
    variant('lumen-parameter-repeated', 'lumen-3-2', { parameters: [...(lumen.parameters as unknown[]),
      { id: 'effort', displayName: 'Effort', values: [{ value: 'ultra' }] }] }),
    variant('lumen-values-empty', 'lumen-3-2', effortValues([])),
  ];
  const { catalog } = await cursorWith(t, rows);
  for (const model of rows.slice(1, -1).map(({ id }) => String(id))) {
    assert.deepEqual(menuShapes(catalog, model), lumenShapes(), model);
  }
  assert.deepEqual(menuShapes(catalog, 'lumen-values-empty'), lumenShapes(NONE));
});

test("a non-current model's menu with an ID the protocol cannot carry is left out, and the session still lists", async (t) => {
  const rows: CursorModelRow[] = [
    ...catalogModels(),
    variant('lumen-value-padded', 'lumen-3-2', effortValues([...lumenEffort, { value: ' padded' }])),
    variant('lumen-value-overlong', 'lumen-3-2', effortValues([...lumenEffort, { value: '😀'.repeat(129) }])),
  ];
  const { instance } = await cursorInstance(t, rows);
  // Control: the instance's flat union takes these values too, and its listing already fails on them.
  await assert.rejects(async () => instance.configuration!.listConfiguration());
  const session = await instance.adapter.createSession({ ...sessionInput, configuration: { ...selected, selections: [
    { key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'lumen-3-2' } },
  ] } });
  assert(session.configuration.kind === 'selectable');
  const current = await session.configuration.listConfiguration();
  assert.equal(selectField(current, 'model').currentValue, 'lumen-3-2');
  for (const model of ['lumen-value-padded', 'lumen-value-overlong']) {
    assert.deepEqual(menuShapes(current, model), lumenShapes(undefined, true), model);
  }
  await session.close({ reason: 'idle' });
});

test('a default the marked variant sets ambiguously or to an unlisted value is dropped, and the menu stays', async (t) => {
  const marked = (lumen.variants as { params: { id: string; value: string }[]; isDefault?: boolean }[]);
  const withDefault = (params: unknown) => ({ variants: marked.map((entry) => entry.isDefault ? { ...entry, params } : entry) });
  const defaultParams = marked.find(({ isDefault }) => isDefault)!.params;
  const effortSetTo = (value: string) => defaultParams.map((param) => param.id === 'effort' ? { ...param, value } : param);
  const rows: CursorModelRow[] = [
    { id: 'auto', displayName: 'Auto' },
    variant('lumen-default-unlisted', 'lumen-3-2', withDefault(effortSetTo('ultra'))),
    variant('lumen-default-sentinel', 'lumen-3-2', withDefault(effortSetTo('cursor-default'))),
    variant('lumen-default-repeated', 'lumen-3-2', withDefault([...defaultParams, { id: 'effort', value: 'high' }])),
    variant('lumen-default-twice', 'lumen-3-2', { variants: marked.map((entry) => ({ ...entry, isDefault: true })) }),
    variant('lumen-default-malformed', 'lumen-3-2', withDefault('effort=medium')),
  ];
  const { catalog } = await cursorWith(t, rows);
  for (const model of ['lumen-default-unlisted', 'lumen-default-sentinel', 'lumen-default-repeated']) {
    assert.deepEqual(menuShapes(catalog, model), lumenShapes(EFFORT), model);
  }
  const withoutDefaults = { context: CONTEXT.slice(0, -1), effort: EFFORT, fast: FAST.slice(0, -1) };
  assert.deepEqual(menuShapes(catalog, 'lumen-default-twice'), withoutDefaults);
  assert.deepEqual(menuShapes(catalog, 'lumen-default-malformed'), withoutDefaults);
});
