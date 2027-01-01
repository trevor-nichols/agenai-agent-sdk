// ------------------------------------------------------------------------------------------------
//                controlledRelease.test.ts - Replay the 0.180.0 control fields alongside a synthetic account
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { controls } from './support/controlledPeer.js';

test('0.180.0 menu projections keep new effort values, listed tiers and a conflicting Plan preset', async t => {
  const text = await readFile(new URL('./support/controls/0.180.0/reads.json', import.meta.url), 'utf8');
  const sample: Record<string, CodexJsonObject[]> = JSON.parse(text);
  const { available, peer } = await controls(t, {
    reads: {
      'model/list': () => ({ result: { data: sample['model/list']!, nextCursor: null } }),
      'permissionProfile/list': () => ({ result: { data: sample['permissionProfile/list']!, nextCursor: null } }),
      'collaborationMode/list': () => ({ result: { data: sample['collaborationMode/list']! } }),
    },
  });
  const discovery = await available();
  const row = discovery.menu.models.find(entry => entry.isDefault);
  assert.ok(row?.supportedReasoningEfforts.includes('persistent'));
  assert.ok(row?.serviceTiers.includes('priority'));
  assert.equal(row?.multiAgentVersion, 'v2');
  assert.deepEqual(discovery.menu.permissionProfiles, [':read-only']);
  assert.equal(discovery.menu.collaborationModes.find(entry => entry.mode === 'plan')?.reasoningEffort, 'medium');
  assert.equal(peer.writes('thread/start').length, 0);
  assert.equal(peer.writes('turn/start').length, 0);
});
