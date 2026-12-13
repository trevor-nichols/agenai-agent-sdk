// ------------------------------------------------------------------------------------------------
//                variantMenuEvidence.test.ts - Only a model's own row, from a model list OpenCode answered with, decides its menu (EP-20261205-001 D7; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { openCodeRecordingPath } from '../src/testing/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeTurn, runOpenCodeTurn } from './support/harness.js';
import { codes, ended, modelWrites, NOT_SENT, pair, SOL, turns } from './support/variantScene.js';

const recorded = () => JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
const DEFAULT_MODEL = 'openai/gpt-6.2-sol';

// Spec: note 1 (known menu); OpenCode 2.4.3 `packages/schema/src/provider.ts:9`, `model.ts:20` (string provider ids). Peer: injected rows and record.
test('a found model whose provider id holds a slash is not judged by the listed row its joined reference collides with: close puts it '
  + 'back as found', async (t) => {
  const catalogs = recorded();
  catalogs.models.data.push({ ...catalogs.models.data[0], providerID: 'a', id: 'b/c', name: 'Collider', variants: [{ id: 'high' }] });
  const found = { providerID: 'a/b', id: 'c', variant: 'x' };
  const diagnostics: string[] = [];
  const harness = await createOpenCodeHarness({ catalogs, events: [turns(1, 'collide')],
    sessions: { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build', model: found } } },
  { native: true, options: { onDiagnostic: (row) => { diagnostics.push(row.reasonCode); } } });
  t.after(harness.dispose);
  const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: SOL }]));
  await runOpenCodeTurn(session, openCodeTurn('On Sol', '1'));
  await session.close({ reason: 'idle' });
  assert.deepEqual({ writes: modelWrites(harness.requests), omitted: diagnostics.filter((code) => code === NOT_SENT) },
    { writes: [pair(SOL, 'default'), found], omitted: [] });
});

// Spec: note 1 (an exact default-model row needs a read model list). Peer: injected model list answers.
test('a variant OpenCode\'s default model lacks is left out only when OpenCode\'s model list answered with a list, even an empty one; with no '
  + 'content or no list the default model\'s menu is unknown and the pair goes as before', async (t) => {
  const malformed = recorded();
  malformed.models = { ...malformed.models, data: { models: 'not a list' } };
  const empty = recorded();
  empty.models = { ...empty.models, data: [] };
  const cases = [['an empty list', { catalogs: empty }, [pair(DEFAULT_MODEL, 'default')], [NOT_SENT]],
    ['no content', { catalogReads: { '/api/model': Array.from({ length: 8 }, () => ({ status: 204 })) } }, [pair(DEFAULT_MODEL, 'none')], []],
    ['a 200 without a list', { catalogs: malformed }, [pair(DEFAULT_MODEL, 'none')], []]] as const;
  for (const [label, scenario, writes, warned] of cases) {
    await t.test(label, async () => {
      const harness = await createOpenCodeHarness({ events: [turns(1, label.replaceAll(' ', '-'))], ...scenario });
      try {
        const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'variant', optionId: 'none' }]));
        const events = await runOpenCodeTurn(session, openCodeTurn('On OpenCode\'s default model', '1'));
        assert.deepEqual([modelWrites(harness.requests), codes(events), ended(events)], [writes, warned, 'completed']);
      } finally {
        await harness.dispose();
      }
    });
  }
});
