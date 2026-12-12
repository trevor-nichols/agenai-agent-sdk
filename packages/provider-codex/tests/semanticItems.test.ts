// ------------------------------------------------------------------------------------------------
//                semanticItems.test.ts - Codex command, file and review item semantics - Dependencies: mapper
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexDisplay } from '../src/node/displayText.js';
import { CodexItemMappingError } from '../src/node/mapperItems.js';
import type { CodexRuntimeMappingContext } from '../src/node/mapperTypes.js';
import {
  completedCodexItem,
  REDACTING_DISPLAY,
  WITH_REDACTING_POLICY,
  WITHOUT_DISPLAY_POLICY,
} from './support/codexMapping.js';

const CONTEXT: CodexRuntimeMappingContext = {
  sessionId: parseAgentSessionId('codex-semantic-session'),
  turnId: parseAgentTurnId('codex-semantic-turn'),
  providerThreadId: 'codex-thread',
  occurredAt: '2026-08-08T12:00:00.000Z',
  workingDirectory: '/srv/agenai/workspace',
};

const completedItem = (type: string, fields: Readonly<Record<string, unknown>> = {}, display?: CodexDisplay) =>
  completedCodexItem({ ...CONTEXT, display }, type, fields);

function rejectsItem(type: string, fields: Readonly<Record<string, unknown>>, reasonCode: string): void {
  assert.throws(
    () => completedItem(type, fields),
    (error: unknown) => error instanceof CodexItemMappingError && error.reasonCode === reasonCode,
  );
}

test('Codex command details are bounded, redacted, relative, and typed', async (t) => {
  const commandDetails = (command: unknown, display?: CodexDisplay) => {
    const payload = completedItem('commandExecution', { command, cwd: '/srv/agenai/workspace', exitCode: 0, durationMs: 42 }, display);
    assert.equal(payload.itemKind, 'command_execution');
    return payload.itemKind === 'command_execution' ? payload.details : undefined;
  };
  const bounded = {
    commandSummary: `printf ${'x'.repeat(1_993)}`,
    workingPath: '.',
    exitCode: 0,
    durationMs: 42,
    truncated: true,
  };
  const longCommand = `printf ${'x'.repeat(2_100)}`;
  const credentialCommand = 'vendor-cli --api-key supersecretvalue';

  await t.test(WITHOUT_DISPLAY_POLICY, () => {
    assert.deepEqual(commandDetails(longCommand), bounded);
    assert.deepEqual(commandDetails(credentialCommand), {
      commandSummary: 'vendor-cli --api-key supersecretvalue', workingPath: '.', exitCode: 0, durationMs: 42,
    });
  });
  await t.test(WITH_REDACTING_POLICY, () => {
    assert.deepEqual(commandDetails(longCommand, REDACTING_DISPLAY), bounded);
    const redacted = commandDetails(credentialCommand, REDACTING_DISPLAY);
    assert.ok(redacted?.commandSummary);
    const { commandSummary, ...rest } = redacted;
    assert.deepEqual(rest, { workingPath: '.', exitCode: 0, durationMs: 42 });
    assert.doesNotMatch(commandSummary, /supersecretvalue/u);
  });

  rejectsItem('commandExecution', { durationMs: -1 }, 'codex_command_duration_invalid');
});

test('Codex file details canonicalize, deduplicate, sort, rename, and truncate', () => {
  const payload = completedItem('fileChange', {
    changes: [
      { path: '/srv/agenai/workspace/zeta.ts', kind: { type: 'update', move_path: null }, diff: 'private patch omitted' },
      {
        path: '/srv/agenai/workspace/old.ts',
        kind: { type: 'update', move_path: '/srv/agenai/workspace/renamed.ts' },
        diff: 'private patch omitted',
      },
      { path: '/srv/agenai/workspace/alpha.ts', kind: { type: 'add' }, diff: 'private patch omitted' },
      { path: '/srv/agenai/workspace/zeta.ts', kind: { type: 'update', move_path: null }, diff: 'duplicate provider observation' },
    ],
  });
  assert.equal(payload.itemKind, 'file_change');
  if (payload.itemKind !== 'file_change') return;
  assert.deepEqual(payload.details, {
    changes: [
      { path: 'alpha.ts', changeKind: 'created' },
      { path: 'renamed.ts', changeKind: 'renamed' },
      { path: 'zeta.ts', changeKind: 'modified' },
    ],
  });

  const oversized = completedItem('fileChange', {
    changes: Array.from({ length: 101 }, (_, index) => ({
      path: `/srv/agenai/workspace/file-${String(index).padStart(3, '0')}.ts`,
      kind: { type: 'add' },
      diff: '',
    })),
  });
  assert.equal(oversized.itemKind, 'file_change');
  if (oversized.itemKind !== 'file_change') return;
  assert.equal(oversized.details?.changes.length, 100);
  assert.equal(oversized.details?.truncated, true);
  assert.equal(oversized.details?.changes[0]?.path, 'file-000.ts');
  assert.equal(oversized.details?.changes.at(-1)?.path, 'file-099.ts');
});

test('Codex treats an omitted update move path as a modification', () => {
  const payload = completedItem('fileChange', {
    changes: [{ path: '/srv/agenai/workspace/modified.ts', kind: { type: 'update' }, diff: 'private patch omitted' }],
  });

  assert.equal(payload.itemKind, 'file_change');
  if (payload.itemKind !== 'file_change') return;
  assert.deepEqual(payload.details?.changes, [{ path: 'modified.ts', changeKind: 'modified' }]);
});

test('Codex file details sort paths by Unicode code point', () => {
  const privateUsePath = '\uE000.ts';
  const supplementaryPath = '\u{10000}.ts';
  const payload = completedItem('fileChange', {
    changes: [
      { path: supplementaryPath, kind: { type: 'update', move_path: null }, diff: '' },
      { path: privateUsePath, kind: { type: 'update', move_path: null }, diff: '' },
    ],
  });

  assert.equal(payload.itemKind, 'file_change');
  if (payload.itemKind !== 'file_change') return;
  assert.deepEqual(payload.details?.changes, [
    { path: privateUsePath, changeKind: 'modified' },
    { path: supplementaryPath, changeKind: 'modified' },
  ]);
});

test('Codex file details leave out, never trim or refuse, a path the protocol cannot carry exactly', () => {
  const payload = completedItem('fileChange', {
    changes: [
      { path: '/etc/hosts', kind: { type: 'update', move_path: null }, diff: '' },
      { path: '/srv/agenai/workspace/notes.md ', kind: { type: 'add' }, diff: '' },
      { path: '/srv/agenai/workspace/kept.ts', kind: { type: 'add' }, diff: '' },
    ],
  });
  assert.equal(payload.itemKind, 'file_change');
  if (payload.itemKind !== 'file_change') return;
  assert.deepEqual(payload.details, { changes: [{ path: 'kept.ts', changeKind: 'created' }], truncated: true });
  assert.equal(completedItem('fileChange', {
    changes: [{ path: '/etc/hosts', kind: { type: 'update', move_path: null }, diff: '' }],
  }).itemKind, 'file_change');
});

test('Codex file details reject invalid paths and moves, and conservatively classify conflicting changes', () => {
  rejectsItem(
    'fileChange',
    { changes: [{ path: 42, kind: { type: 'update', move_path: null }, diff: '' }] },
    'codex_file_change_path_invalid',
  );
  const conflicting = completedItem('fileChange', {
    changes: [
      { path: 'same.ts', kind: { type: 'add' }, diff: '' },
      { path: 'same.ts', kind: { type: 'delete' }, diff: '' },
    ],
  });
  assert.equal(conflicting.itemKind, 'file_change');
  assert.deepEqual(conflicting.itemKind === 'file_change' && conflicting.details?.changes, [{ path: 'same.ts', changeKind: 'unknown' }]);
  rejectsItem(
    'fileChange',
    { changes: [{ path: 'moved.ts', kind: { type: 'update', move_path: 42 }, diff: '' }] },
    'codex_file_change_kind_invalid',
  );
});

test('Codex review lifecycle preserves bounded entered target and exited report', () => {
  const entered = completedItem('enteredReviewMode', { review: `  ${'t'.repeat(4_001)}  ` });
  assert.equal(entered.itemKind, 'review');
  if (entered.itemKind !== 'review') return;
  assert.deepEqual(entered.details, { phase: 'entered', target: 't'.repeat(4_000), truncated: true });

  const exited = completedItem('exitedReviewMode', { review: 'No actionable findings.' });
  assert.equal(exited.itemKind, 'review');
  if (exited.itemKind !== 'review') return;
  assert.deepEqual(exited.details, { phase: 'exited', report: 'No actionable findings.' });

  rejectsItem('enteredReviewMode', { review: '   ' }, 'codex_review_target_invalid');
  rejectsItem('exitedReviewMode', {}, 'codex_review_report_invalid');
});
