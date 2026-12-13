// ------------------------------------------------------------------------------------------------
//                stderrHold.test.ts - One process's held stderr and its bound, with Claude Code's report still pending
// ------------------------------------------------------------------------------------------------
// A process that loads MCP servers holds its guarded stderr until its report settles. The report here never settles: what reaches
// the observer is what the bound released. Reaching the bound (exactly, or past it) records incomplete protection first, then
// releases everything held through the guard, unaltered, and what follows passes through.

import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import { createClaudeCodeCredentialGuard } from '../src/node/credentials.js';
import { CLAUDE_CODE_HELD_STDERR_MAX_BYTES, createClaudeCodeProcessReporter } from '../src/node/diagnostics.js';

const MAX = CLAUDE_CODE_HELD_STDERR_MAX_BYTES;

/** A holding reporter whose report never settles: every observer call and bound record, in order. */
function holding() {
  const events: string[] = [];
  let bytes = '';
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret('test-value-0090-held')], { always: true })!;
  const reporter = createClaudeCodeProcessReporter({ guard, harnessLogs: [], hold: true, onHoldExceeded: () => events.push('exceeded'),
    stderr: (chunk) => { events.push('observed'); bytes += Buffer.from(chunk).toString('latin1'); } });
  return { events, reporter, bytes: () => bytes };
}

test('stderr below the bound waits for the report; the report settling releases it', () => {
  const run = holding();
  run.reporter.onStderr('x'.repeat(MAX - 1));
  assert.equal(run.events.length, 0);
  run.reporter.settle();
  assert.equal(run.bytes(), 'x'.repeat(MAX - 1));
  assert.ok(!run.events.includes('exceeded'));
});

for (const [label, writes] of [
  ['exactly the bound in one write', [MAX]],
  ['the bound reached by its last byte', [MAX - 1, 1]],
  ['one byte past the bound in one write', [MAX + 1]],
  ['held bytes, then a write past the bound', [MAX - 1, 2]],
] as const) {
  test(`${label}: incomplete protection is recorded, then everything held leaves at once, with the report pending`, () => {
    const run = holding();
    for (const size of writes) run.reporter.onStderr('x'.repeat(size));
    const total = writes.reduce((sum, size) => sum + size, 0);
    assert.equal(run.events[0], 'exceeded', 'recorded before the observer hears anything');
    assert.equal(run.events.filter((event) => event === 'exceeded').length, 1);
    assert.equal(run.bytes(), 'x'.repeat(total));
  });
}

test('after the bound, stderr passes through the guard at once, and the bound is recorded once', () => {
  const run = holding();
  run.reporter.onStderr('x'.repeat(MAX));
  run.reporter.onStderr('then test-value-0090-held\n');
  assert.equal(run.bytes(), `${'x'.repeat(MAX)}then [REDACTED]\n`);
  assert.equal(run.events.filter((event) => event === 'exceeded').length, 1);
});
