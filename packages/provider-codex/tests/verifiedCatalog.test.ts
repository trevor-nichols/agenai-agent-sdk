// ------------------------------------------------------------------------------------------------
//                verifiedCatalog.test.ts - Complete native menus and their exact public pairs - Dependencies: scripted client
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { safeParseAgentSessionConfigurationFor } from '@agen-ai/agent-protocol';

import { CodexAppServerClient } from '../src/node/client.js';
import { CODEX_RAW_DISPLAY, createCodexDisplay, type CodexDisplay } from '../src/node/displayText.js';
import { isCodexAppServerRequest, type CodexJsonObject, type CodexJsonValue } from '../src/node/protocol.js';
import { createScriptedCodexAppServerTransport } from '../src/node/transport.js';
import {
  assertVerifiedCatalogPublication,
  readVerifiedCodexCatalog,
  verifiedCatalogOffers,
} from '../src/node/verification/catalog.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { codexCatalogConfiguration } from './support/testConfiguration.js';

const incomplete = { message: 'catalog_incomplete' };
const page = (data: readonly CodexJsonValue[], nextCursor: CodexJsonValue = null) => ({ data, nextCursor });
const first = {
  id: 'picker-a', model: 'a', isDefault: true, hidden: false, defaultReasoningEffort: 'low',
  supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
};
const second = {
  id: 'picker-b', model: 'b', isDefault: false, hidden: false, defaultReasoningEffort: 'new-effort',
  supportedReasoningEfforts: [{ reasoningEffort: 'new-effort' }],
};

interface Settings {
  readonly config?: CodexJsonObject;
  readonly profiles?: CodexJsonObject;
  readonly display?: CodexDisplay;
  readonly requests?: CodexJsonObject[];
  readonly signal?: AbortSignal;
  readonly onPage?: (index: number) => void;
}

async function read(pages: readonly CodexJsonValue[], settings: Settings = {}) {
  const transport = createScriptedCodexAppServerTransport();
  let index = 0;
  const client = new CodexAppServerClient({ idPrefix: 'verified-menu', transport: {
    ...transport,
    async send(message) {
      await transport.send(message);
      if (!isCodexAppServerRequest(message)) return;
      const { method, id, params } = message;
      if (method === 'permissionProfile/list') {
        transport.push({ id, result: settings.profiles ?? CODEX_EFFECTIVE_CONFIGURATION.permissionProfileList });
        return;
      }
      assert.equal(method, 'model/list');
      settings.requests?.push(params!);
      settings.onPage?.(index);
      if (index < pages.length) transport.push({ id, result: pages[index++] });
      else transport.push({ id, error: { code: -1, message: 'private native failure' } });
    },
  } });
  try {
    const config = { config: { model: null, model_reasoning_effort: null, ...settings.config } };
    return await readVerifiedCodexCatalog(client, '/project', config, settings.display ?? CODEX_RAW_DISPLAY,
      settings.signal ?? new AbortController().signal);
  } finally {
    await client.close();
  }
}

test('ordinary model listing still omits provider and cursor', async () => {
  const transport = createScriptedCodexAppServerTransport([{ id: 'ordinary-1', result: page([first]) }]);
  const client = new CodexAppServerClient({ transport, idPrefix: 'ordinary' });
  try {
    await client.listModels();
    assert.deepEqual(transport.sentMessages, [{ id: 'ordinary-1', method: 'model/list', params: { limit: 100, includeHidden: false } }]);
  } finally {
    await client.close();
  }
});

test('each verified page names the provider and offers only exact dispatch and effort pairs', async () => {
  const requests: CodexJsonObject[] = [];
  const { catalog } = await read([page([first], 'page+2='), page([second])], { requests });
  const common = { modelProvider: 'openai', limit: 100, includeHidden: false };
  assert.deepEqual(requests, [common, { ...common, cursor: 'page+2=' }]);
  for (const [model, effort, offered] of [
    ['a', 'high', true], ['b', 'new-effort', true], ['a', 'new-effort', false], ['b', 'low', false], ['picker-b', 'new-effort', false],
  ] as const) {
    const configuration = codexCatalogConfiguration(catalog, 'verified', { model, reasoning_effort: effort });
    assert.equal(safeParseAgentSessionConfigurationFor(catalog, configuration).success, offered);
    assert.equal(verifiedCatalogOffers(catalog, model, effort), offered);
  }
  assert.equal(verifiedCatalogOffers(catalog, 'codex-default', 'high'), false);
  assert.equal(verifiedCatalogOffers(catalog, 'a', 'codex-default'), false);
  assert.equal(verifiedCatalogOffers(catalog, 'a', ''), false);
});

test('identical choices collapse across pages and effort lists without binding order or wording', async () => {
  const original = await read([page([first, second])]);
  const reworded = { ...first, description: 'new', displayName: 'renamed',
    supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'updated' }, ...first.supportedReasoningEfforts] };
  const revised = await read([page([second, reworded], 'more'), page([first])]);
  assert.equal(revised.signature, original.signature);
  assertVerifiedCatalogPublication(revised.catalog, original.signature);

  for (const change of [
    page([{ ...first, id: 'another-picker' }, second]),
    page([{ ...first, defaultReasoningEffort: 'high' }, second]),
    page([{ ...first, isDefault: false }, { ...second, isDefault: true }]),
    page([{ ...first, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }, second]),
  ]) assert.notEqual((await read([change])).signature, original.signature);
  const changes: readonly CodexJsonObject[] = [{ model: 'a' }, { model_reasoning_effort: 'high' }];
  for (const config of changes) {
    assert.notEqual((await read([page([first, second])], { config })).signature, original.signature);
  }
});

test('a failed, malformed, repeated or unbounded continuation never returns a partial catalog', async () => {
  const start = page([first], 'next');
  for (const pages of [
    [start], [start, page([second], 'next')], [start, page([second], 'other'), page([], 'next')],
    [{ data: [first] }], [null], [{ data: {}, nextCursor: null }], [page([])],
    ...[0, false, '', ' ', ' trailing ', 'x\0y', 'x'.repeat(4_097)].map((cursor) => [page([first], cursor)]),
  ]) await assert.rejects(read(pages), incomplete);

  for (const [length, rows, expected] of [[101, 1, 100], [11, 100, 11]]) {
    const requests: CodexJsonObject[] = [];
    const pages = Array.from({ length }, (_, index) => page(Array(rows).fill(first), index === length - 1 ? null : String(index)));
    await assert.rejects(read(pages, { requests }), incomplete);
    assert.equal(requests.length, expected);
  }
});

test('an abort between pages stops the shared operation before the continuation', async () => {
  const controller = new AbortController();
  const requests: CodexJsonObject[] = [];
  await assert.rejects(read([page([first], 'next'), page([second])], {
    signal: controller.signal, requests, onPage: () => controller.abort(),
  }), { name: 'AbortError' });
  assert.equal(requests.length, 1);
});

test('missing or conflicting native identities, visibility, effort menus and defaults fail closed', async () => {
  for (const rows of [
    [null], [{ ...first, id: null }], [{ ...first, model: null }], [{ ...first, model: 'codex-default' }],
    [{ ...first, model: ' x' }], [{ ...first, model: '😀'.repeat(129) }], [{ ...first, id: '[REDACTED]' }],
    [{ ...first, hidden: true }], [{ ...first, hidden: null }], [{ ...first, isDefault: 'yes' }], [second],
    [first, { ...second, isDefault: true }], [first, { ...second, id: first.id }], [first, { ...second, id: first.model }],
    [first, { ...second, model: first.id }], [first, { ...second, model: first.model }],
    [first, { ...first, defaultReasoningEffort: 'high' }], [first, { ...first, isDefault: false }],
    [first, { ...first, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }],
    [{ ...first, defaultReasoningEffort: null }], [{ ...first, defaultReasoningEffort: 'unlisted' }],
    ...[[], null, 'low', [null], [{ reasoningEffort: 'low' }, { reasoningEffort: 'codex-default' }]]
      .map((supportedReasoningEfforts) => [{ ...first, supportedReasoningEfforts }]),
  ]) await assert.rejects(read([page(rows)]), incomplete);
  const invalid: readonly CodexJsonObject[] = [{ model: 'picker-a' }, { model: true }, { model_reasoning_effort: 'unlisted' }];
  for (const config of invalid) {
    await assert.rejects(read([page([first])], { config }), incomplete);
  }
});

test('a protected ID cannot enter the catalog even though machine identities normally pass through', async () => {
  const secret = 'synthetic-hidden-identifier-1234567890';
  const display = createCodexDisplay(undefined, [secret]);
  for (const change of [{ id: secret }, { model: secret }, {
    defaultReasoningEffort: secret, supportedReasoningEfforts: [{ reasoningEffort: secret }],
  }]) await assert.rejects(read([page([{ ...first, ...change }])], { display }), incomplete);
  const profiles = page([{ id: secret, allowed: true }]);
  await assert.rejects(read([page([first])], { display, profiles }), incomplete);
  const { catalog } = await read([page([{ ...first, displayName: secret }])], { display });
  assert.equal(JSON.stringify(catalog).includes(secret), false);
});

function menu(modelCount: number, effortCount: number) {
  const supportedReasoningEfforts = Array.from({ length: effortCount }, (_, index) => ({ reasoningEffort: 'effort-' + index }));
  return page(Array.from({ length: modelCount }, (_, index) => ({
    id: 'model-' + index, model: 'model-' + index, isDefault: index === 0, hidden: false,
    defaultReasoningEffort: 'effort-0', supportedReasoningEfforts,
  })));
}

test('the reserved default occupies one slot per model and effort field', async () => {
  const models = await read([menu(99, 1)]);
  assert.ok(verifiedCatalogOffers(models.catalog, 'model-98', 'effort-0'));
  const efforts = await read([menu(1, 99)]);
  assert.ok(verifiedCatalogOffers(efforts.catalog, 'model-0', 'effort-98'));
  await assert.rejects(read([menu(100, 1)]), incomplete);
  await assert.rejects(read([menu(1, 100)]), incomplete);
});

test('a dependent menu dropped at the 5,000 descriptor limit invalidates the entire result', async () => {
  const complete = await read([menu(50, 99)]);
  assert.ok(verifiedCatalogOffers(complete.catalog, 'model-49', 'effort-98'));
  await assert.rejects(read([menu(51, 99)]), incomplete);
});

test('publication must preserve exact model IDs, dependent options, defaults and flat effort choices', async () => {
  const { catalog, signature } = await read([page([first, second])]);
  for (const fieldKey of ['model', 'reasoning_effort']) {
    const fields = catalog.fields.map((field) => field.key === fieldKey && field.fieldKind === 'single_select'
      ? { ...field, options: field.options.map((option) => ({ ...option, optionId: '[REDACTED]' })) } : field);
    assert.throws(() => assertVerifiedCatalogPublication({ ...catalog, fields }, signature), incomplete);
  }
  const changed = await read([page([{ ...first, defaultReasoningEffort: 'high' }, second])]);
  assert.throws(() => assertVerifiedCatalogPublication(changed.catalog, signature), incomplete);
  const removed = await read([page([first])]);
  assert.throws(() => assertVerifiedCatalogPublication(removed.catalog, signature), incomplete);
});
