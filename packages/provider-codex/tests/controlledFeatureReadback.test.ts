// ------------------------------------------------------------------------------------------------
//                controlledFeatureReadback.test.ts - Thread-specific Codex feature evidence
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCodexControlReceipt } from '../src/index.js';
import { controls, pair } from './support/controlledPeer.js';
import type { CodexRecordedAnswer } from './support/recordedAppServer.js';
import { submit } from './support/verifiedSession.js';

const features = 'experimentalFeature/list';
const generation = { name: 'image_generation', enabled: false, defaultEnabled: true, stage: 'stable' };
const viewer = { ...generation, name: 'view_image', enabled: true };
const choice = { ...pair, viewImage: true, imageGeneration: false };
const faults = {
  missing: 'incomplete', ambiguous: 'ambiguous', malformed: 'incomplete', removed: 'unsupported', foreign: 'incomplete',
};

for (const phase of ['open', 'send'] as const) {
  for (const [fault, reason] of Object.entries(faults)) {
    test(`Codex refuses ${fault} thread feature data at ${phase} despite a stable process registry`, async t => {
      let failing = phase === 'open';
      const { adapter, approve, peer } = await controls(t, { key: phase === 'send', reads: {
        [features]: ({ params }): CodexRecordedAnswer => {
          if (params.threadId == null) return { result: { data: [viewer, generation], nextCursor: null } };
          const threadId = params.threadId;
          if (params.cursor == null) {
            const data = failing && fault === 'ambiguous' ? [viewer, generation] : [viewer];
            return { result: { threadId, data, nextCursor: 'second' } };
          }
          const data = failing && fault === 'missing' ? [] : [{
            ...generation,
            ...(failing && fault === 'malformed' && { enabled: 'false' }),
            ...(failing && fault === 'ambiguous' && { enabled: true }),
            ...(failing && fault === 'removed' && { stage: 'removed' }),
          }];
          return { result: { threadId: failing && fault === 'foreign' ? 'elsewhere' : threadId, data, nextCursor: null } };
        },
      } });
      const { input, launch } = await approve(choice, ['viewImage', 'imageGeneration']);
      if (phase === 'open') await assert.rejects(async () => adapter.createSession(input));
      else {
        const session = await adapter.createSession(input);
        failing = true;
        await assert.rejects(submit(session));
        await session.close({ reason: 'other' });
      }
      const receipt = parseCodexControlReceipt(launch.receipt());
      assert.deepEqual([receipt.send, receipt.refusal?.phase, receipt.refusal?.code], ['refused', phase, reason]);
      assert.equal(peer.writes('turn/start').length, 0);
      const scoped = peer.writes(features).filter(frame => frame.params?.threadId != null);
      assert.deepEqual(scoped.map(frame => frame.params?.cursor),
        phase === 'open' ? [undefined, 'second'] : [undefined, 'second', undefined, 'second']);
      assert(scoped.every(frame => frame.params?.threadId === receipt.ids.sessionId && frame.params?.compact === false));
      const reports = receipt.observations.filter(row => row.kind === 'reported' && row.field === 'imageGeneration');
      assert.equal(reports.length, phase === 'open' ? 0 : 1);
    });
  }
}

test('Codex confirms each requested flag once across two scoped reads and ignores unselected flags', async t => {
  const { execute, peer } = await controls(t);
  const { receipt } = await execute(choice, ['viewImage', 'imageGeneration']);
  const scoped = peer.writes(features).filter(frame => frame.params?.threadId != null);
  assert.equal(scoped.length, 2);
  assert.deepEqual(receipt.observations.flatMap(row => row.kind === 'reported' && row.source === features
    ? [[row.field, row.value, row.timing]] : []), [
    ['viewImage', true, 'before_input'], ['imageGeneration', false, 'before_input'],
  ]);
  assert.equal(peer.writes('turn/start').length, 1);
  assert.equal(receipt.cleanup, 'confirmed');
});

test('Codex stops Default questions when their supporting flag changes before input', async t => {
  let enabled = true;
  const { approve, adapter, peer } = await controls(t, { reads: {
    [features]: ({ params }) => ({ result: { data: [{
      name: 'default_mode_request_user_input', enabled: params.threadId == null || enabled,
      defaultEnabled: false, stage: 'underDevelopment',
    }], nextCursor: null } }),
  } });
  const { input, launch } = await approve({ ...pair, requestUserInput: true });
  const session = await adapter.createSession(input);
  enabled = false;
  await assert.rejects(submit(session));
  await session.close({ reason: 'other' });
  const receipt = parseCodexControlReceipt(launch.receipt());
  assert.deepEqual([receipt.refusal?.phase, receipt.refusal?.code, receipt.refusal?.field],
    ['send', 'mismatch', 'requestUserInput']);
  assert(!receipt.observations.some(row => row.kind === 'reported' && row.field === 'requestUserInput'));
  assert.equal(peer.writes('turn/start').length, 0);
});

test('Codex skips thread feature reads when the tool choice has no feature dependency', async t => {
  for (const selection of [pair, { ...pair, requestUserInput: false },
    { ...pair, collaboration: 'plan', reasoningEffort: 'medium', requestUserInput: true }] as const) {
    const { execute, peer } = await controls(t);
    await execute(selection);
    assert.equal(peer.writes(features).filter(frame => frame.params?.threadId != null).length, 0);
    assert.equal(peer.writes('turn/start').length, 1);
  }
});
