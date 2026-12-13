// ------------------------------------------------------------------------------------------------
//                emptyParses.test.ts - A trace or census parse that reads nothing fails (checklist 6, Codex's review 38 B)
// ------------------------------------------------------------------------------------------------
// Codex's parser read nothing because strace pads the PID column inside a PID namespace and the binary ran through a launch link,
// and its census passed empty. Here the trace's line pattern reads a padded PID column, and the binary sweep, the source reader and
// the SDK surface parse each throw on input they read nothing from (the trace itself throws when it read no call or never saw Claude
// Code start, which only its Linux run can show).

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readClaudeCodeSource } from './support/claudeBinary.js';
import { sweepClaudeCode } from './support/claudeSweep.js';
import { CLAUDE_TRACE_SYSCALL } from './support/claudeTrace.js';
import { sdkSurface } from './support/sdkSurface.js';

test('the trace reads a call whatever the padding of its PID column', () => {
  for (const line of ['12 openat(AT_FDCWD, "/etc/hosts", O_RDONLY) = 3', '    12 openat(AT_FDCWD, "/etc/hosts", O_RDONLY) = 3',
    '1234  execve("/usr/bin/env", ["env"], 0x0) = 0']) {
    const match = CLAUDE_TRACE_SYSCALL.exec(line);
    assert.ok(match, line);
    assert.match(match[1]!, /^\d+$/u);
  }
});

test('a binary sweep, a source read and an SDK surface parse that read nothing fail rather than passing empty', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agen-ai-claude-empty-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const empty = join(directory, 'claude');
  await writeFile(empty, 'not a Claude Code binary');
  assert.throws(() => readClaudeCodeSource(empty), /no Claude Code module/u);
  assert.throws(() => sweepClaudeCode(empty, 'anchor'), /read 0 modules/u);
  assert.throws(() => sdkSurface('', ''), /the SDK surface parse read no message/u);
});
