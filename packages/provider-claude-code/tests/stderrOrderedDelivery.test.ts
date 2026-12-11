// ------------------------------------------------------------------------------------------------
//                stderrOrderedDelivery.test.ts - Every guarded write follows a classification of the inputs current when it writes
// ------------------------------------------------------------------------------------------------
// A process reporter over inputs the test moves: `arrive()` adds an input, and a classification covers the inputs there when it
// started. The final flush of what the guard holds back takes the same ordered path as a chunk; a write after a classification
// that an arrival overtook classifies again; a classification that fails lets the bytes go with what is known, and the process
// hears once that values are pending, however many paths say so.

import assert from 'node:assert/strict';
import test from 'node:test';

import { PLACEHOLDER } from './support/ambientTurns.js';
import { createClaudeCodeCredentialGuard } from '../src/node/credentials.js';
import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import { createClaudeCodeProcessReporter } from '../src/node/diagnostics.js';

const SECRET = 'test-value-0180-late-secret';

/** A holding reporter whose inputs' classification runs `classify` (its round, from 1). */
function reporting(classify: (round: number) => Promise<void> | void) {
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret('test-value-0001-seed')], { always: true })!;
  let [inputs, covered, rounds, shown] = [0, 0, 0, ''];
  const events: string[] = [];
  const reporter = createClaudeCodeProcessReporter({ guard, harnessLogs: [], hold: true, onValuesPending: () => events.push('pending'),
    stderr: (chunk) => { shown += Buffer.from(chunk).toString('latin1'); },
    inputs: { current: () => covered === inputs, classify: async () => {
      const seen = inputs;
      rounds += 1;
      await classify(rounds);
      covered = seen;
    } } });
  const learn = () => guard.learn([claudeCodeDeclaredSecret(SECRET)]);
  return { reporter, events, learn, arrive: () => { inputs += 1; }, shown: () => shown, rounds: () => rounds };
}

test('the final flush takes the ordered path: what the guard held back leaves only after the inputs that arrived since are classified', async () => {
  const run = reporting(() => run.learn());
  await run.reporter.settle();
  // Written while nothing new had arrived: the guard holds back the tail of a run that may go on.
  run.reporter.onStderr(`tail: ${SECRET}`);
  run.arrive();
  await run.reporter.finish();
  assert.equal(run.rounds(), 1);
  assert.ok(run.shown().endsWith(PLACEHOLDER) && !run.shown().endsWith(SECRET.slice(-1)), run.shown());
});

test('an input that arrives while a release classifies: it classifies again before it writes', async () => {
  const run = reporting((round) => { if (round === 1) run.arrive(); else run.learn(); });
  run.arrive();
  run.reporter.onStderr(`line: ${SECRET} end\n`);
  await run.reporter.settle();
  assert.equal(run.rounds(), 2);
  assert.equal(run.shown(), `line: ${PLACEHOLDER} end\n`);
});

test('a classification that fails: the held bytes leave with what is known, and the release reports a value pending', async () => {
  const run = reporting(() => { throw new Error('the reader failed'); });
  run.arrive();
  run.reporter.onStderr('line: westward end\n');
  await run.reporter.settle();
  assert.equal(run.shown(), 'line: westward end\n');
  assert.deepEqual(run.events, ['pending']);
});

test('a classification that fails while the report read says a value waits: the process hears once that values are pending', async () => {
  const run = reporting(() => { throw new Error('the reader failed'); });
  // The report read running for the process says a value waits: the release's own notice and the failed classification's both apply.
  run.reporter.waiting({ pending: true, lookup: false });
  run.arrive();
  run.reporter.onStderr('line: westward end\n');
  await run.reporter.settle();
  run.arrive();
  run.reporter.onStderr('later: westward end\n');
  await run.reporter.finish();
  assert.equal(run.shown(), 'line: westward end\nlater: westward end\n');
  assert.deepEqual(run.events, ['pending']);
});
