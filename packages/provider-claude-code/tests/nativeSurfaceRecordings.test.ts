// ------------------------------------------------------------------------------------------------
//                nativeSurfaceRecordings.test.ts - The native surface each recording contributes (checklist 13)
// ------------------------------------------------------------------------------------------------
// The names each SDK and CLI recording carries (support/recordedSurface.ts) feed the native surface
// census. Their counts per recording are pinned, so a recording that gains or loses a name says so here.

import assert from 'node:assert/strict';
import test from 'node:test';

import { recordedSurface } from './support/recordedSurface.js';

/** Distinct [message kinds, tools, initialize fields, capabilities] per recording. */
const RECORDED_COUNTS: Readonly<Record<string, readonly number[]>> = {
  'sdk/bad-cwd': [0, 0, 0, 0],
  'sdk/compact-resume-fork': [8, 27, 0, 20], 'sdk/compact-resume-fork-compact': [10, 27, 0, 20],
  'sdk/compact-resume-fork-fork': [8, 27, 0, 20], 'sdk/compact-resume-fork-resume': [8, 27, 0, 20],
  'sdk/config': [8, 27, 46, 20], 'sdk/crash': [7, 27, 0, 20], 'sdk/image-turn': [8, 27, 0, 20],
  'sdk/interrupt': [10, 27, 0, 20], 'sdk/invalid-key': [7, 27, 0, 20], 'sdk/mcp': [10, 27, 0, 20],
  'sdk/native-turn': [10, 27, 0, 20], 'sdk/owner-executable': [9, 27, 0, 19], 'sdk/plan-mode': [10, 27, 0, 20],
  'sdk/questions': [10, 27, 0, 20], 'sdk/steering': [11, 27, 0, 20], 'sdk/structured-output': [10, 28, 0, 20],
  'sdk/subagents': [15, 27, 0, 20], 'sdk/user-dialog': [9, 27, 0, 20], 'sdk/web': [10, 27, 0, 20],
  'cli/crash': [0, 0, 46, 6], 'cli/native-turn': [0, 0, 46, 6], 'cli/owner-executable': [0, 0, 45, 6],
};

test('each recording contributes its own native surface counts', () => {
  const kinds = ['message', 'tool', 'initialize_field', 'capability'];
  assert.deepEqual(Object.fromEntries(recordedSurface.map(([name, surface]) =>
    [name, kinds.map((kind) => surface.filter((entry) => entry.kind === kind).length)])), RECORDED_COUNTS);
});
