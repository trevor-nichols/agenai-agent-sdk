// ------------------------------------------------------------------------------------------------
//                parameterMenuPublication.test.ts - Display text and identities in Cursor's parameter menus
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import { fakeKey, sessionInput } from './support.js';
import { catalogModels, cursorInstance, cursorWith, menu, menus, opening, optionIds, selectField, SENTINEL } from './support/parameterMenus.js';

const labels = (options: readonly { optionId: string; label: string }[] | undefined) => options?.map(({ optionId, label }) => [optionId, label]);

test('an unnamed parameter value is labelled with the value itself, in its flat field and in each menu', async (t) => {
  const { catalog } = await cursorWith(t, catalogModels());
  assert.deepEqual(labels(selectField(catalog, 'model-param.thinking').options),
    [['cursor-default', 'Cursor default'], ['false', 'false'], ['true', 'true']]);
  assert.deepEqual(labels(menu(catalog, 'lumen-2-8', 'thinking')?.options),
    [['cursor-default', 'Cursor default'], ['false', 'false'], ['true', 'true']]);
  // Control: a named value keeps Cursor's name.
  assert.deepEqual(labels(selectField(catalog, 'model-param.context').options.slice(0, 1)), [['1m', '1M']]);
});

test('menus publish native identities verbatim and mask credentials in their labels', async (t) => {
  const seen: Parameters<ProviderDisplayPolicy>[] = [];
  const scope = `scope-${fakeKey}`;
  const raw = `raw-${fakeKey}`;
  const { catalog } = await cursorWith(t, [
    { id: 'auto', displayName: 'Auto' },
    { id: 'guarded', displayName: 'Guarded', parameters: [
      { id: 'effort', displayName: 'Effort', values: [{ value: 'high', displayName: `High ${fakeKey}` }, { value: raw }] },
      { id: scope, displayName: 'Scope', values: [{ value: 'wide', displayName: 'Wide' }] },
    ], variants: [{ isDefault: true, params: [{ id: 'effort', value: 'high' }, { id: scope, value: 'wide' }] }] },
  ], { displayPolicy(value, context) { seen.push([value, context]); return value; } });
  assert.deepEqual(menus(catalog, 'guarded'), [
    { fieldKey: 'model-param.effort', defaultOptionId: 'high', options: [
      SENTINEL, { optionId: 'high', label: 'High [REDACTED]' }, { optionId: raw, label: 'raw-[REDACTED]' },
    ] },
    { fieldKey: `model-param.${scope}`, defaultOptionId: 'wide', options: [SENTINEL, { optionId: 'wide', label: 'Wide' }] },
  ]);
  const references = ['model-param.effort', `model-param.${scope}`, 'high', 'wide'];
  assert.deepEqual(seen.filter(([value]) => references.includes(value) || value.includes(fakeKey)), []);
  assert(seen.every(([, { field }]) => field.startsWith('configuration.')));
  // The unnamed value reaches the policy only as its masked label.
  assert.deepEqual(seen.filter(([value]) => value.startsWith('raw-')).map(([value, { field }]) => [value, field]),
    [['raw-[REDACTED]', 'configuration.label']]);
});

test("a menu whose label holds a credential the guard learns later in the same listing is left out, and the listing stands", async (t) => {
  const rotated = 'proxy-rotated-0f1e2d3c4b5a69788796a5b4c3d2e1f0';
  const original = process.env.INFERENCE_PROXY_JWT;
  t.after(() => { if (original === undefined) delete process.env.INFERENCE_PROXY_JWT; else process.env.INFERENCE_PROXY_JWT = original; });
  const effort = (values: readonly (readonly [string, string])[]) =>
    [{ id: 'effort', displayName: 'Effort', values: values.map(([value, displayName]) => ({ value, displayName })) }];
  let rotate: (() => void) | undefined;
  const { instance } = await cursorInstance(t, [
    { id: 'auto', displayName: 'Auto' },
    { id: 'first', displayName: 'First', parameters: effort([['high', 'High']]) },
    { id: 'later', displayName: 'Later', parameters: [...effort([['deep', `Deep ${rotated}`], ['high', 'High']]),
      { id: 'depth', displayName: 'Depth', values: [{ value: 'shallow', displayName: 'Shallow' }] }] },
  ], { displayPolicy(value) {
    // The proxy credential rotates while the session lists, and a readiness check started from the callback for a field
    // label only the later model names learns it, after that model's value labels were formatted.
    if (value === 'Depth') { rotate?.(); rotate = undefined; }
    return value;
  } });
  const catalog = await instance.configuration!.listConfiguration();
  const session = await instance.adapter.createSession({ ...sessionInput, configuration: opening(catalog, { model: 'first' }) });
  assert(session.configuration.kind === 'selectable');
  rotate = () => {
    process.env.INFERENCE_PROXY_JWT = rotated;
    void Promise.resolve(instance.checkReadiness({ signal: AbortSignal.timeout(5_000) })).catch(() => undefined);
  };
  const current = await session.configuration.listConfiguration();
  assert.equal(rotate, undefined);
  // Controls: the session's effort field lists only the selected model's values, and that model keeps its menu.
  assert.deepEqual(optionIds(selectField(current, 'model-param.effort')), ['cursor-default', 'high']);
  assert.deepEqual(menu(current, 'first', 'effort')?.options.map(({ optionId }) => optionId), ['cursor-default', 'high']);
  assert.deepEqual(menu(current, 'later', 'depth')?.options.map(({ optionId }) => optionId), ['cursor-default', 'shallow']);
  assert.equal(menu(current, 'later', 'effort'), undefined);
  assert.equal(JSON.stringify(current).includes(rotated), false);
  await session.close({ reason: 'idle' });
});

test('an instance listing masks a credential learned after formatting flat labels without calling the policy again', async (t) => {
  const rotated = 'proxy-rotated-5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d';
  const original = process.env.INFERENCE_PROXY_JWT;
  delete process.env.INFERENCE_PROXY_JWT;
  t.after(() => {
    if (original === undefined) delete process.env.INFERENCE_PROXY_JWT;
    else process.env.INFERENCE_PROXY_JWT = original;
  });
  const effort = (values: readonly (readonly [string, string])[]) => ({
    id: 'effort', displayName: `Effort ${rotated}`,
    values: values.map(([value, displayName]) => ({ value, displayName })),
  });
  const seen: string[] = [];
  let rotate: (() => void) | undefined;
  let readiness: Promise<unknown> | undefined;
  const { instance } = await cursorInstance(t, [
    { id: 'auto', displayName: 'Auto' },
    { id: 'first', displayName: 'First', parameters: [effort([['high', 'High']])] },
    { id: 'later', displayName: 'Later', parameters: [
      effort([['deep', `Deep ${rotated}`], ['high', 'High']]),
      { id: 'depth', displayName: 'Depth', values: [{ value: 'shallow', displayName: 'Shallow' }] },
    ] },
    { id: 'named', displayName: `Named ${rotated}`, description: `Description ${rotated}` },
  ], { displayPolicy(value) {
    seen.push(value.replaceAll(rotated, '<rotated>'));
    if (value === 'Depth') { rotate?.(); rotate = undefined; }
    return value;
  } });
  rotate = () => {
    process.env.INFERENCE_PROXY_JWT = rotated;
    readiness = Promise.resolve(instance.checkReadiness({ signal: AbortSignal.timeout(5_000) }));
  };
  const catalog = await instance.configuration!.listConfiguration();
  await readiness;
  assert.equal(rotate, undefined);
  assert.deepEqual(seen, [
    'Auto', 'First', 'Later', 'Named <rotated>', 'Description <rotated>',
    'High', 'Effort <rotated>', 'Deep <rotated>', 'High', 'Shallow', 'Depth',
  ]);
  const flatEffort = selectField(catalog, 'model-param.effort');
  assert.deepEqual(labels(flatEffort.options), [
    ['cursor-default', 'Cursor default'], ['deep', 'Deep [REDACTED]'], ['high', 'High'],
  ]);
  assert.equal(flatEffort.label, 'Effort [REDACTED]');
  const named = selectField(catalog, 'model').options.find(({ optionId }) => optionId === 'named');
  assert.equal(named?.label, 'Named [REDACTED]');
  assert.equal(named?.description, 'Description [REDACTED]');
  assert.equal(menu(catalog, 'later', 'effort'), undefined);
  assert.deepEqual(labels(menu(catalog, 'later', 'depth')?.options), [['cursor-default', 'Cursor default'], ['shallow', 'Shallow']]);
  assert.equal(JSON.stringify(catalog).includes(rotated), false);
});

test('a listing rejects a model ID the protocol refuses before its parameter labels reach the display policy', async (t) => {
  const seen: string[] = [];
  const { instance } = await cursorInstance(t, [
    { id: 'bad ', displayName: 'Named', parameters: [
      { id: 'depth', displayName: 'Depth', values: [{ value: 'shallow', displayName: 'Shallow' }] },
    ] },
  ], { displayPolicy(value) { seen.push(value); return value; } });
  await assert.rejects(async () => instance.configuration!.listConfiguration(), { name: 'AgentProtocolValidationError' });
  assert.deepEqual(seen, ['Named']);
});

test('a credential learned while model labels are formatted is masked in every value label after them, flat and nested', async (t) => {
  const rotated = 'proxy-rotated-9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b';
  const original = process.env.INFERENCE_PROXY_JWT;
  t.after(() => { if (original === undefined) delete process.env.INFERENCE_PROXY_JWT; else process.env.INFERENCE_PROXY_JWT = original; });
  const effort = (values: readonly (readonly [string, string])[]) =>
    [{ id: 'effort', displayName: 'Effort', values: values.map(([value, displayName]) => ({ value, displayName })) }];
  let rotate: (() => void) | undefined;
  const { instance } = await cursorInstance(t, [
    { id: 'auto', displayName: 'Auto' },
    { id: 'first', displayName: 'First', parameters: effort([['high', 'High']]) },
    { id: 'later', displayName: 'Later', parameters: effort([['deep', `Deep ${rotated}`], ['high', 'High']]) },
  ], { displayPolicy(value) {
    // A readiness check started from the first model label's callback learns the rotated proxy credential.
    if (value === 'First') { rotate?.(); rotate = undefined; }
    return value;
  } });
  rotate = () => {
    process.env.INFERENCE_PROXY_JWT = rotated;
    void Promise.resolve(instance.checkReadiness({ signal: AbortSignal.timeout(5_000) })).catch(() => undefined);
  };
  const catalog = await instance.configuration!.listConfiguration();
  assert.equal(rotate, undefined);
  const deep = (options: readonly { optionId: string; label: string }[] | undefined) => options?.find(({ optionId }) => optionId === 'deep')?.label;
  assert.equal(deep(selectField(catalog, 'model-param.effort').options), 'Deep [REDACTED]');
  assert.equal(deep(menu(catalog, 'later', 'effort')?.options), 'Deep [REDACTED]');
  assert.equal(JSON.stringify(catalog).includes(rotated), false);
});
