// ------------------------------------------------------------------------------------------------
//                diffSummary.test.ts - Bounded non-authoritative native diff summaries - Dependencies: diffSummary
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_ARTIFACT_CANDIDATE_MAX_BYTES } from '@agen-ai/agent-runtime';

import {
  analyzeCodexDiff,
  summarizeCodexDiff,
} from '../src/node/diffSummary.js';

test('summarizes a valid native Codex diff without retaining artifact bytes', () => {
  const summary = summarizeCodexDiff([
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,2 @@',
    '-before',
    '+after',
    '+added',
    '',
  ].join('\n'));

  assert.deepEqual(summary, {
    summary: 'Codex updated 1 file.',
    fileCount: 1,
    byteSize: 101,
    additions: 2,
    deletions: 1,
  });
});

test('marks malformed and binary provider observations without promoting them to authority', () => {
  assert.deepEqual(summarizeCodexDiff('not a unified patch'), {
    summary: 'Codex updated 0 files. The provider diff format was incomplete.',
    fileCount: 0,
    byteSize: 19,
    additions: 0,
    deletions: 0,
    malformed: true,
  });

  const binary = summarizeCodexDiff([
    'diff --git a/image.png b/image.png',
    'Binary files a/image.png and b/image.png differ',
    '',
  ].join('\n'));
  assert.equal(binary.binary, true);
  assert.equal(binary.malformed, undefined);
  assert.match(binary.summary, /Binary changes are included\./u);
});

test('bounds oversized observations and handles invalid and empty payloads deterministically', () => {
  const oversized = analyzeCodexDiff([
    'diff --git a/large.txt b/large.txt',
    '--- a/large.txt',
    '+++ b/large.txt',
    '@@ -0,0 +1,1 @@',
    `+${'x'.repeat(AGENT_ARTIFACT_CANDIDATE_MAX_BYTES)}`,
    '',
  ].join('\n'));
  assert.equal(oversized.truncated, true);
  assert.match(oversized.summary, /complete diff is unavailable/u);

  assert.deepEqual(summarizeCodexDiff(''), {
    summary: 'Codex reported no file changes.',
    fileCount: 0,
    byteSize: 0,
    additions: 0,
    deletions: 0,
  });
  assert.equal(summarizeCodexDiff(null).malformed, true);
});
