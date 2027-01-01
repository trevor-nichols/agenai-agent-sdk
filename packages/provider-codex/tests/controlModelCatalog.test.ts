// ------------------------------------------------------------------------------------------------
//                controlModelCatalog.test.ts - Match private native model evidence to the verified picker
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ControlError } from '@agen-ai/provider-kit';

import type { CodexControlModel } from '../src/controlTypes.js';
import { codexModelSupport, readCodexModelCatalog } from '../src/node/controls/modelCatalog.js';

const model: CodexControlModel = {
  id: 'picker-alias', model: 'dispatch-model', label: 'Model label', isDefault: true, serviceTiers: [],
  defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'future'],
};
const modalities = ['text', 'image'];
const raw = {
  slug: model.model, visibility: 'list', supported_in_api: true, shell_type: 'unified_exec', input_modalities: modalities,
  supported_reasoning_levels: model.supportedReasoningEfforts.map(effort => ({ effort, description: 'Private description' })),
  default_reasoning_level: 'medium', support_verbosity: true,
  base_instructions: 'Private instructions with a "quoted": "key", braces {}, and a trailing backslash \\',
};
const none = { summary: false, verbosity: false, shell: false };
const all = { summary: true, verbosity: true, shell: true };
const read = (...models: unknown[]) => readCodexModelCatalog(JSON.stringify({ models }) + '\n');

test('Codex joins only the exact dispatch slug and keeps descriptions and instructions private', () => {
  const catalog = read({ ...raw, slug: model.id, support_verbosity: false }, raw);
  assert.doesNotMatch(JSON.stringify([...catalog]), /Private/u);
  for (const route of ['chatgpt', 'api_key'] as const) {
    const support = codexModelSupport(catalog, model, modalities, route);
    assert.deepEqual(support, all);
    assert.ok(Object.isFrozen(support));
    assert.deepEqual(codexModelSupport(undefined, model, modalities, route), none);
    for (const slug of [model.id, model.label, 'dispatch', 'Dispatch-Model', 'dispatch-model-alt', 'org/dispatch-model']) {
      assert.deepEqual(codexModelSupport(read({ ...raw, slug }), model, modalities, route), none);
    }
  }
});

test('Codex accepts native summary omission and preserves explicit support bits independently', () => {
  for (const summary of [undefined, false, true]) {
    for (const verbosity of [false, true]) for (const shell of [false, true]) {
      const catalog = read({
        ...raw, support_verbosity: verbosity, supports_reasoning_summary_parameter: summary,
        shell_type: shell ? 'unified_exec' : 'disabled', tool_mode: 'code_mode_only',
      });
      assert.deepEqual(codexModelSupport(catalog, model, modalities, 'chatgpt'), {
        summary: summary ?? true, verbosity, shell,
      });
    }
  }
  const chatOnly = read({ ...raw, supported_in_api: false });
  assert.deepEqual(codexModelSupport(chatOnly, model, modalities, 'api_key'), none);
  assert.deepEqual(codexModelSupport(chatOnly, model, modalities, 'chatgpt'), all);
  const implicit = read({ ...raw, default_reasoning_level: undefined, supported_reasoning_levels: [{ effort: 'none' }] });
  assert.deepEqual(codexModelSupport(implicit, {
    ...model, supportedReasoningEfforts: ['none'], defaultReasoningEffort: 'none',
  }, modalities, 'chatgpt'), all);
});

test('Codex withholds support for hidden, ambiguous, malformed and stale catalog entries', () => {
  for (const duplicate of [raw, { ...raw, visibility: 'hide' }, { slug: raw.slug }]) {
    for (const catalog of [read(raw, duplicate), read(duplicate, raw)]) {
      assert.deepEqual(codexModelSupport(catalog, model, modalities, 'chatgpt'), none);
    }
  }
  for (const changes of [
    { visibility: 'hide' }, { visibility: 'none' }, { visibility: undefined }, { supported_in_api: 'true' },
    { shell_type: null }, { shell_type: 'new' }, { support_verbosity: undefined }, { support_verbosity: 'true' },
    { supports_reasoning_summary_parameter: 'false' }, { supports_reasoning_summary_parameter: null },
    { input_modalities: undefined }, { input_modalities: ['text', 'text'] }, { input_modalities: ['text', 'image', 'audio'] },
    { default_reasoning_level: 'low' }, { default_reasoning_level: undefined },
    { supported_reasoning_levels: raw.supported_reasoning_levels.slice(0, 2) },
    { supported_reasoning_levels: [...raw.supported_reasoning_levels].reverse() },
    { supported_reasoning_levels: [...raw.supported_reasoning_levels, { effort: 'medium' }] },
    { supported_reasoning_levels: [{ effort: 'medium' }, null] },
  ]) {
    const catalog = read({ ...raw, ...changes });
    assert.deepEqual(codexModelSupport(catalog, model, modalities, 'chatgpt'), none);
  }
  for (const observed of [undefined, [], ['image'], ['image', 'text']]) {
    assert.deepEqual(codexModelSupport(read(raw), model, observed, 'api_key'), none);
  }
});

test('Codex rejects duplicate JSON keys and unbounded input without surfacing catalog text', () => {
  const json = JSON.stringify({ models: [raw] });
  const distinct = json.replace('"support_verbosity":true', '"support_verbosity":true,"search":{"7":1.00,"1":1e-5}');
  assert.deepEqual(codexModelSupport(readCodexModelCatalog(distinct), model, modalities, 'chatgpt'), all);
  for (const invalid of [
    'null', '{}', '[]', '{"models":null}', '{"models":[{}]}', '{"models":[Private instruction]}',
    json.replace('"models":', '"models":[],"models":'),
    json.replace('"support_verbosity":true', '"support_verbosity":false,"support_verbosit\\u0079":true'),
    JSON.stringify({ models: Array(1_001).fill({ slug: 'duplicate' }) }),
    JSON.stringify({ models: [{ ...raw, base_instructions: 'é'.repeat(4 * 1024 * 1024) }] }),
  ]) {
    assert.throws(() => readCodexModelCatalog(invalid), (error: unknown) =>
      error instanceof ControlError && error.reason.code === 'incomplete' && error.reason.phase === 'discover'
        && !String(error).includes('Private'));
  }
});
