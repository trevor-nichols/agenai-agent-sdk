// ------------------------------------------------------------------------------------------------
//                toolEvidence.test.ts - Outcome authority for combinations of native evidence
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { createCursorToolEvidence } from '../src/node/toolStatus.js';

type Meaning = 'positive' | 'negative' | 'silent';
type NativeResult = { value: unknown; shell: Meaning; mcp: Meaning };
const both = (value: unknown, meaning: Meaning): NativeResult => ({ value, shell: meaning, mcp: meaning });
const results = [
  both(undefined, 'silent'),
  both(null, 'silent'),
  both({}, 'silent'),
  both({ status: 'success' }, 'silent'),
  both({ status: 'success', value: null }, 'silent'),
  both({ status: 'future', value: {} }, 'silent'),
  both({ status: 'success', value: {} }, 'positive'),
  both({ status: 'error', error: { message: 'Native failure' } }, 'negative'),
  both({ case: 'success', value: {} }, 'silent'),
  both({ stdout: '', exitCode: 0 }, 'silent'),
  { value: { status: 'success', value: { exitCode: 9 } }, shell: 'negative', mcp: 'positive' },
  { value: { status: 'success', value: { signal: 'SIGINT' } }, shell: 'negative', mcp: 'positive' },
  { value: { status: 'success', value: { exitCode: 'future' } }, shell: 'silent', mcp: 'positive' },
  { value: { status: 'success', value: { signal: 3 } }, shell: 'silent', mcp: 'positive' },
  { value: { status: 'success', value: { isError: true } }, shell: 'positive', mcp: 'negative' },
  both({ status: 'success', value: { isError: false } }, 'positive'),
  { value: { status: 'success', value: { isError: 'future' } }, shell: 'positive', mcp: 'silent' },
  both({ status: 'future', case: 'success', value: {} }, 'silent'),
  both({ status: 'success', case: 'future', value: {} }, 'positive'),
] satisfies NativeResult[];

const phases = [undefined, 'future', 'running', 'completed', 'error'] as const;
const exitCodes = [undefined, 'future', 0, 7, '7'] as const;
const stopFlags = [
  { data: {}, failed: false },
  { data: { aborted: 'future', abortReason: 'future', oomKill: { kind: 'UNCONFIRMED' } }, failed: false },
  { data: { aborted: true }, failed: true },
  { data: { abortReason: 'TIMEOUT' }, failed: true },
  { data: { oomKill: { kind: 'COMMAND_KILLED' } }, failed: true },
] as const;

test('native tool evidence follows the independent outcome oracle on every combination', (t) => {
  for (const kind of ['shell', 'mcp'] as const) {
    let cases = 0;
    const codes = kind === 'shell' ? exitCodes : [undefined];
    const flags = kind === 'shell' ? stopFlags : [stopFlags[0]];
    for (const callback of phases) for (const reported of results)
      for (const mirror of phases) for (const echoed of results)
        for (const exit of codes) for (const stop of flags) {
          const failed = [callback, mirror].includes('error') || [reported[kind], echoed[kind]].includes('negative')
            || (kind === 'shell' && (exit === 7 || stop.failed));
          const confirmed = [[callback, reported[kind]], [mirror, echoed[kind]]]
            .some(([phase, meaning]) => phase === 'completed' && meaning === 'positive');
          const expected = failed ? 'failed' : confirmed ? 'completed' : undefined;
          const evidence = createCursorToolEvidence();
          if (kind === 'shell') evidence.shellExit({ code: exit, ...stop.data });
          evidence.observe(callback, reported.value, kind);
          evidence.observe(mirror, echoed.value, kind);
          const actual = evidence.outcome();
          const final = evidence.outcome(true);
          if (actual !== expected || final !== (expected ?? 'failed')) {
            assert.fail(JSON.stringify({ kind, callback, reported, mirror, echoed, exit, stop, expected, actual, final }));
          }
          cases++;
        }
    assert.equal(cases, kind === 'shell' ? 225_625 : 9_025);
    t.diagnostic(`${kind}: ${cases} evidence combinations`);
  }
});
