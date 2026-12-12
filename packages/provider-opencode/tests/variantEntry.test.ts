// ------------------------------------------------------------------------------------------------
//                variantEntry.test.ts - Plan entry, a refused normalized write and the model sentinel keeping a variant, in wire order (EP-20261205-001 D1, D2; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeTurn, runOpenCodeTurn } from './support/harness.js';
import { codes, ended, modelReads, nextModelRead, NOT_SENT, pair, select, SOL, TERRA, turns, warnings, withoutVariant } from './support/variantScene.js';

const sessions = (model: Readonly<Record<string, string>>) => ({ [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build', model } });
const opening = (model: string, variant: string) => openCodeSelectedConfiguration([{ key: 'model', optionId: model }, { key: 'variant', optionId: variant }]);
/** Each agent switch, model switch and prompt OpenCode received, in order. */
const posts = (requests: () => readonly Readonly<Record<string, any>>[]) => requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|model|prompt)$/u.test(String(entry.path)))
  .map((entry) => (String(entry.path).endsWith('/agent') ? `agent ${entry.body.agent}`
    : String(entry.path).endsWith('/model') ? `model ${entry.body.model.id} ${entry.body.model.variant}` : 'prompt'));

// Spec row: plan entry. Peer: injected starting record; source-derived resolution, recorded envelope.
test('a plan turn\'s entry over an equal pair OpenCode cannot run writes plan mode\'s agent, then the model with default, then its prompt, '
  + 'and warns; over a listed equal pair it writes only the agent', async (t) => {
  for (const [label, held, configured, expected] of [
    ['repair', pair(SOL, 'none'), opening(SOL, 'none'), { posts: ['agent plan', 'model gpt-6.1-sol default', 'prompt', 'agent build'], warned: [NOT_SENT] }],
    ['control', pair(TERRA, 'none'), opening(TERRA, 'none'), { posts: ['agent plan', 'prompt', 'agent build'], warned: [] }],
  ] as const) {
    await t.test(label, async () => {
      const harness = await createOpenCodeHarness({ sessions: sessions(held), events: [turns(1, `entry-${label}`)], resolveVariants: true });
      try {
        const session = await harness.resumeSession(configured);
        const plan = await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'));
        assert.deepEqual({ posts: posts(harness.requests), warned: codes(plan), ended: ended(plan) }, { ...expected, ended: 'completed' });
      } finally {
        await harness.dispose();
      }
    });
  }
});

// Spec: "Notice payload and operation ownership", ordinary turn and plan entry. Peer: injected model write refusal (400).
test('a turn or plan entry whose normalized model write OpenCode refuses fails before its prompt and still carries the omission once', async (t) => {
  for (const [mode, expected] of [['default', ['model gpt-6.1-sol default']], ['plan', ['agent plan', 'model gpt-6.1-sol default', 'agent build']]] as const) {
    await t.test(mode, async () => {
      const harness = await createOpenCodeHarness({ events: [turns(1, `refused-${mode}`)], rejectedModelWrites: [0] });
      try {
        const session = await harness.createSession(opening(SOL, 'none'));
        const events = await runOpenCodeTurn(session, openCodeTurn('First', '1', mode));
        assert.deepEqual({ posts: posts(harness.requests), warned: codes(events).filter((code) => code === NOT_SENT), ended: ended(events) },
          { posts: expected, warned: [NOT_SENT], ended: 'failed opencode_transport_invalid_request' });
      } finally {
        await harness.dispose();
      }
    });
  }
});

// EP D2 (a choice once a session). Recorded catalogs: Flint takes text only and lists no none.
test('a plan turn whose entry writes Flint with default and whose image Flint cannot take fails before its prompt, warning of the omission '
  + 'once though its entry and its plan end both left it out', async (t) => {
  const harness = await createOpenCodeHarness({ sessions: sessions(pair(TERRA, 'default')), events: [turns(1, 'image')] });
  t.after(harness.dispose);
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const path = join(harness.root, 'pixel.png');
  writeFileSync(path, pixel);
  const session = await harness.resumeSession(opening('opencode/flint-40b-free', 'none'));
  const events = await runOpenCodeTurn(session, { ...openCodeTurn('Plan from the picture', '1', 'plan'), parts: [{ type: 'text', text: 'Plan from the picture' },
    { type: 'image', source: { type: 'local_file', path, mediaType: 'image/png', byteSize: pixel.byteLength, widthPixels: 1, heightPixels: 1,
      sha256: createHash('sha256').update(pixel).digest('hex') } }] });
  assert.deepEqual({ posts: posts(harness.requests), warned: codes(events).filter((code) => code === NOT_SENT), ended: ended(events) },
    { posts: ['agent plan', 'model flint-40b-free default', 'agent build'], warned: [NOT_SENT], ended: 'failed opencode_image_input_unadvertised' });
});

// Spec row: select model sentinel while variant remains concrete. Peer: injected model list change at the selection's read.
test('selecting OpenCode default for the model keeps the chosen variant on the model the session holds: listed, nothing is written; dropped, '
  + 'the model is written with default and the selection warns', async (t) => {
  for (const dropped of [false, true]) {
    await t.test(dropped ? 'dropped' : 'listed', async () => {
      const harness = await createOpenCodeHarness({ events: [turns(2, `sentinel-${dropped}`)], resolveVariants: true,
        modelChanges: [{ models: withoutVariant(TERRA, 'none') }] });
      try {
        const session = await harness.createSession(opening(TERRA, 'none'));
        const before = modelReads(harness.requests);
        await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
        await nextModelRead(harness.requests, before);
        if (dropped) harness.armModelChange();
        const selected = await select(session, 'model', 'opencode-default');
        const next = await runOpenCodeTurn(session, openCodeTurn('On what it holds', '2'));
        assert.deepEqual({ posts: posts(harness.requests), warned: warnings(selected.outputs), next: [codes(next), ended(next)] }, {
          posts: ['model gpt-6.1-terra none', 'prompt', ...(dropped ? ['model gpt-6.1-terra default'] : []), 'prompt'],
          warned: dropped ? [[NOT_SENT, 'openai/gpt-6.1-terra does not offer the variant none, so it was not sent.']] : [], next: [[], 'completed'] });
      } finally {
        await harness.dispose();
      }
    });
  }
});
