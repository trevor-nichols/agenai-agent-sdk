// ------------------------------------------------------------------------------------------------
//                variantSwitch.test.ts - A selected variant the target model lacks is left out of the write, and only that (EP-20261205-001 D1, D3; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentConfigurationCatalog } from '@agen-ai/agent-protocol';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeTurn, runOpenCodeTurn } from './support/harness.js';
import { catalog, codes, ended, modelReads, modelWrites, nextModelRead, NOT_OFFERED, NOT_SENT, pair, select, SOL, TERRA, turns, warnings,
  withoutVariant } from './support/variantScene.js';

const current = (from: AgentConfigurationCatalog, key: string) => from.fields.find((field) => field.key === key)?.currentValue;
const flat = (from: AgentConfigurationCatalog, key: string) => {
  const field = from.fields.find((entry) => entry.key === key);
  return field?.fieldKind === 'single_select' ? field.options.map(({ optionId }) => optionId) : [];
};
const opening = (model: string, variant?: string) => openCodeSelectedConfiguration([{ key: 'model', optionId: model },
  ...(variant ? [{ key: 'variant', optionId: variant }] : [])]);

// Spec rows: explicit model-only selection; later ordinary turn. Peer: source-derived resolution, recorded envelope.
test('a switch from Terra with none to Sol writes Sol with OpenCode\'s default variant and warns once in the selection; the next turn runs, '
  + 'the catalog keeps none, and switching back writes Terra with none again', async (t) => {
  const harness = await createOpenCodeHarness({ events: [turns(3, 'switch')], resolveVariants: true });
  t.after(harness.dispose);
  const session = await harness.createSession(opening(TERRA, 'none'));
  const first = await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  const toSol = await select(session, 'model', SOL);
  const shown = current(await catalog(session), 'variant');
  const second = await runOpenCodeTurn(session, openCodeTurn('On Sol', '2'));
  const toTerra = await select(session, 'model', TERRA);
  const third = await runOpenCodeTurn(session, openCodeTurn('Back on Terra', '3'));
  assert.deepEqual({
    writes: modelWrites(harness.requests), statuses: [toSol.status, toTerra.status], shown,
    ended: [ended(first), ended(second), ended(third)],
    warned: [warnings(toSol.outputs), codes(second), codes(toTerra.outputs), codes(third)],
  }, {
    writes: [pair(TERRA, 'none'), pair(SOL, 'default'), pair(TERRA, 'none')], statuses: ['completed', 'completed'], shown: 'none',
    ended: ['completed', 'completed', 'completed'],
    warned: [[[NOT_SENT, 'openai/gpt-6.1-sol does not offer the variant none, so it was not sent.']], [], [], []],
  });
  assert.equal(toSol.outputs?.[0]?.kind === 'event' && toSol.outputs[0].event.turnId, undefined, 'a selection\'s warning belongs to no turn');
});

test('controls: a variant both models list goes to the new model as selected; a model OpenCode does not list keeps its pair; a '
  + 'model-only opening and an explicit OpenCode default reset write default; none of them warns', async (t) => {
  await t.test('Terra with high, then Sol: Sol with high (D3)', async () => {
    const harness = await createOpenCodeHarness({ events: [turns(2, 'listed')], resolveVariants: true });
    try {
      const session = await harness.createSession(opening(TERRA, 'high'));
      await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
      const selected = await select(session, 'model', SOL);
      const next = await runOpenCodeTurn(session, openCodeTurn('On Sol', '2'));
      assert.deepEqual([modelWrites(harness.requests), codes(selected.outputs), codes(next), ended(next)],
        [[pair(TERRA, 'high'), pair(SOL, 'high')], [], [], 'completed']);
    } finally {
      await harness.dispose();
    }
  });
  await t.test('an unlisted model: its menu is unknown, so its pair is written as today', async () => {
    const harness = await createOpenCodeHarness({ events: [turns(1, 'unlisted')], resolveVariants: true });
    try {
      const session = await harness.createSession(opening('zzz/kept-choice', 'none'));
      const events = await runOpenCodeTurn(session, openCodeTurn('Unlisted', '1'));
      assert.deepEqual([modelWrites(harness.requests), codes(events), ended(events)], [[pair('zzz/kept-choice', 'none')], [], 'completed']);
    } finally {
      await harness.dispose();
    }
  });
  await t.test('a model-only opening, then Terra with high reset to OpenCode default', async () => {
    const harness = await createOpenCodeHarness({ events: [turns(2, 'sentinel')], resolveVariants: true });
    try {
      const session = await harness.createSession(opening(TERRA));
      const first = await runOpenCodeTurn(session, openCodeTurn('Model only', '1'));
      const high = await select(session, 'variant', 'high');
      const reset = await select(session, 'variant', 'opencode-default');
      const second = await runOpenCodeTurn(session, openCodeTurn('Reset', '2'));
      assert.deepEqual([modelWrites(harness.requests), [...codes(first), ...codes(high.outputs), ...codes(reset.outputs), ...codes(second)]],
        [[pair(TERRA, 'default'), pair(TERRA, 'high'), pair(TERRA, 'default')], []]);
    } finally {
      await harness.dispose();
    }
  });
});

// Spec row: concrete variant selection with explicit model (the selected-field exception). Peer: injected model list change.
test('a variant selection the runtime admitted from a listing its target model no longer matches fails with opencode_variant_not_offered '
  + 'before any write, and the session keeps its configuration', async (t) => {
  const harness = await createOpenCodeHarness({ events: [turns(2, 'offered')], resolveVariants: true, modelChanges: [{ models: withoutVariant(TERRA, 'none') }] });
  t.after(harness.dispose);
  const session = await harness.createSession(opening(TERRA));
  const before = modelReads(harness.requests);
  await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  await nextModelRead(harness.requests, before);
  harness.armModelChange();
  const refused = await select(session, 'variant', 'none');
  const next = await runOpenCodeTurn(session, openCodeTurn('Still on Terra', '2'));
  assert.deepEqual({ status: refused.status, code: refused.error?.code, outputs: refused.outputs ?? [], writes: modelWrites(harness.requests),
    variant: current(await catalog(session), 'variant'), next: ended(next) },
  { status: 'failed', code: NOT_OFFERED, outputs: [], writes: [pair(TERRA, 'default')], variant: 'opencode-default', next: 'completed' });
});

test('re-selecting the retained variant after a switch to a model that lacks it completes, writes nothing and warns of nothing; the next turn runs',
  async (t) => {
  const harness = await createOpenCodeHarness({ events: [turns(2, 'reselect')], resolveVariants: true });
  t.after(harness.dispose);
  const session = await harness.createSession(opening(TERRA, 'none'));
  await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  await select(session, 'model', SOL);
  const writes = modelWrites(harness.requests).length;
  const again = await select(session, 'variant', 'none');
  const next = await runOpenCodeTurn(session, openCodeTurn('On Sol', '2'));
  assert.deepEqual([again.status, codes(again.outputs), modelWrites(harness.requests).length - writes, ended(next)], ['completed', [], 0, 'completed']);
});

// Spec: "Variant options under the model sentinel". Peer: injected starting session record.
test('under the model sentinel the variant field lists the variants of the model the session holds, not OpenCode\'s default\'s, and a '
  + 'variant only that model lists is written to it', async (t) => {
  const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, model: pair(TERRA, 'default') } };
  const harness = await createOpenCodeHarness({ sessions, events: [turns(1, 'held')], resolveVariants: true });
  t.after(harness.dispose);
  const session = await harness.resumeSession();
  const listed = flat(await catalog(session), 'variant');
  const selected = await select(session, 'variant', 'none');
  const events = await runOpenCodeTurn(session, openCodeTurn('On the held model', '1'));
  assert.deepEqual({ listed, status: selected.status, writes: modelWrites(harness.requests), ended: ended(events) },
    { listed: ['high', 'low', 'max', 'medium', 'none', 'opencode-default', 'xhigh'], status: 'completed', writes: [pair(TERRA, 'none')], ended: 'completed' });
});
