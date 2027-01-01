// ------------------------------------------------------------------------------------------------
//                provenanceCensus.test.ts - Each caller wait ends on its own caller's signal; each write carries its own operation's owner
// ------------------------------------------------------------------------------------------------
// OpenCode's review 45 A classes 3 and 4, under the parent's provenance ruling: a wait or join given the instance's or session's
// lifetime, an unrelated signal or an explicit `undefined`, and a write given the background owner (directly, through a helper, in
// one branch, or on an input no test varies) or a fresh owner nobody waits on, each fail this census. provenanceBreaks.test.ts
// applies each class as a deliberate break.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CLAUDE_CODE_SIGNAL_LESS_WAITS, claudeCodeProgram, claudeCodeProvenanceCensus, claudeCodeProvenanceViolations,
} from './support/provenanceCensus.js';

const program = claudeCodeProgram();

test('every caller wait and join ends on its own caller\'s signal, and every write carries the owner the policy names', () => {
  assert.deepEqual(claudeCodeProvenanceViolations(program), []);
});

test('the census reaches every caller wait and every write the sender makes', () => {
  const { waits, writes } = claudeCodeProvenanceCensus(program);
  const callers = [...waits].filter(([, verdict]) => verdict === 'caller').map(([key]) => key);
  // Joins among them: a repeated sign-out, status read, interrupt or subagent stop, close's joined attempt, and the shared probe.
  for (const join of ['authentication/signOut.ts run: existing.receipt', 'authentication/index.ts readStatus: receipt',
    'session/runtime.ts interrupt: wait', 'session/subagentStop.ts stopClaudeCodeSubagent: wait', 'session/cleanup.ts call: work',
    'driver.ts probe: pending.promise']) assert.ok(callers.includes(join), join);
  for (const wait of ['ports/nativeQuery.ts run: input.loadSdk', 'ports/nativeQuery.ts run: read', 'session/native.ts abortable: promise',
    'session/runtime.ts selectMode: applied', 'session/runtime.ts enter: withinClose']) assert.ok(callers.includes(wait), wait);
  assert.equal(callers.length + CLAUDE_CODE_SIGNAL_LESS_WAITS.length, waits.size);
  assert.ok(callers.length >= 30, `${callers.length} caller waits`);
  assert.equal(writes.size, 14);
});
