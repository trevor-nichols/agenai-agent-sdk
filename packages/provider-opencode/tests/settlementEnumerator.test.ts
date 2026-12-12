// ------------------------------------------------------------------------------------------------
//                settlementEnumerator.test.ts - Item 7's one settlement model, every ordering of a write's evidence against a reference (review 34 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeDiagnostic, OpenCodeFailureReporter } from '../src/node/diagnostics.js';
import { openCodeBackgroundWrites, OpenCodeWriteCallers } from '../src/node/joinedCalls.js';
import { createOpenCodeHttpClient } from '../src/node/transport/client.js';

/**
 * What can happen to one sent write: its exchange answered, or lost (a reset), and, apart from it, a read-back showing
 * the old value or the write's, OpenCode's own events showing the work ran, the receiving process's verified exit, its
 * output read to its end, and the URL answered by another process (a proxy switch).
 */
type Step = 'answer' | 'lost' | 'old' | 'new' | 'event' | 'exit' | 'drain' | 'switch';
type Server = 'spawned' | 'attached';
type Settled = Readonly<{ outcome: 'answered' | 'decided' | 'unanswered' | 'owed'; at: number }>;
const EVIDENCE: readonly Step[] = ['old', 'new', 'event', 'exit', 'drain', 'switch'];

/**
 * The reference: answered by OpenCode's answer, or by evidence of the write's effect (a read-back showing it, its
 * events); unanswered only once the process that received it exited and its output was read to its end, which an
 * attached server's never is; nothing else settles it (a lost response, the old value, another process). First wins.
 */
function reference(server: Server, steps: readonly Step[]): Settled {
  let [exited, drained] = [false, false];
  for (const [at, step] of steps.entries()) {
    if (step === 'answer') return { outcome: 'answered', at };
    if (step === 'new' || step === 'event') return { outcome: 'decided', at };
    if (step === 'exit') exited = true;
    if (step === 'drain') drained = true;
    if (server === 'spawned' && exited && drained) return { outcome: 'unanswered', at };
  }
  return { outcome: 'owed', at: steps.length };
}

const permutations = <T>(items: readonly T[]): T[][] => (items.length <= 1 ? [[...items]]
  : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest])));
const subsets = <T>(items: readonly T[]): T[][] => items.reduce<T[][]>((all, item) => [...all, ...all.map((subset) => [...subset, item])], [[]]);
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The real primitive driven through `steps`: how its once-only late report says the write settled, and after which step. */
async function drive(server: Server, steps: readonly Step[]): Promise<Settled> {
  const exchange = Promise.withResolvers<Response>();
  const [effect, exit, drain] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const reports: string[] = [];
  const failures: OpenCodeFailureReporter = { enabled: true, report(failure) {
    void failure.diagnostics().then((diagnostic) => { reports.push(String((diagnostic as { outcome?: string }).outcome)); });
  } };
  const client = createOpenCodeHttpClient({ origin: 'http://127.0.0.1:4096', directory: '/workspace', failures, loopbackOnly: false,
    fetch: () => exchange.promise,
    // A spawned OpenCode's exit settles a write only once its output was read to its end; an attached one's is never seen.
    ...(server === 'spawned' ? { ended: () => Promise.all([exit.promise, drain.promise]) } : {}) });
  const caller = new AbortController();
  const owner = new OpenCodeWriteCallers();
  owner.wait(caller.signal);
  void client.request({ operation: 'probe.write', method: 'POST', path: '/api/probe', body: {}, owner, decided: effect.promise })
    .catch(() => undefined);
  caller.abort();
  await settle();
  let settled: Settled = { outcome: 'owed', at: steps.length };
  for (const [at, step] of steps.entries()) {
    if (step === 'answer') exchange.resolve(new Response(null, { status: 204 }));
    if (step === 'lost') exchange.reject(new TypeError('the connection was reset'));
    if (step === 'new' || step === 'event') effect.resolve();
    if (step === 'exit') exit.resolve();
    if (step === 'drain') drain.resolve();
    await settle();
    if (reports.length > 0 && settled.outcome === 'owed') settled = { outcome: reports[0] as Settled['outcome'], at };
  }
  await settle();
  client.dispose();
  assert.ok(reports.length <= 1, `reported ${reports.length} times: ${steps.join(' ')}`);
  return settled;
}

test('every ordering of a sent write\'s evidence settles it as the one settlement model says, once, on a spawned and an attached server', { timeout: 300_000 }, async () => {
  const departures: string[] = [];
  let orderings = 0;
  for (const server of ['spawned', 'attached'] as const) {
    for (const evidence of subsets(EVIDENCE)) {
      for (const exchange of [['answer'], ['lost'], []] as const) {
        for (const steps of permutations<Step>([...evidence, ...exchange])) {
          orderings += 1;
          const [expected, actual] = [reference(server, steps), await drive(server, steps)];
          if (expected.outcome !== actual.outcome || expected.at !== actual.at) {
            departures.push(`${server} ${steps.join(' ')}: expected ${expected.outcome}@${expected.at}, got ${actual.outcome}@${actual.at}`);
          }
        }
      }
    }
  }
  assert.equal(orderings, 50_886);
  assert.deepEqual(departures.slice(0, 20), []);
});

test('a prompt or operation reports each settlement only when every caller left', async () => {
  type Action = 'join A' | 'leave A' | 'join B' | 'leave B' | 'dispatch' | 'answer' | 'reset' | 'effect';
  const callers = ['A', 'B'] as const;
  const shared: readonly Action[] = ['join A', 'leave A', 'join B', 'leave B', 'dispatch'];
  for (const outcome of ['answered', 'decided'] as const) {
    const settlement = outcome === 'answered' ? 'answer' : 'effect';
    const actions = [...shared, settlement, ...(outcome === 'decided' ? ['reset'] as const : [])];
    const schedules = permutations(actions).filter((steps) => callers.every((caller) =>
      steps.indexOf(`join ${caller}`) < steps.indexOf(`leave ${caller}`)) && steps.indexOf('dispatch') < steps.indexOf(settlement)
      && (!steps.includes('reset') || steps.indexOf('dispatch') < steps.indexOf('reset')));
    assert.equal(schedules.length, outcome === 'answered' ? 90 : 420);
    for (const operation of ['session.prompt', 'session.compact']) {
      for (const steps of schedules) {
        const owner = new OpenCodeWriteCallers();
        const participant = new OpenCodeWriteCallers();
        const otherOperation = new OpenCodeWriteCallers();
        const leaveOther = otherOperation.wait();
        const sources = { A: new AbortController(), B: new AbortController() };
        const exchange = Promise.withResolvers<Response>();
        const effect = Promise.withResolvers<void>();
        const backgroundEffect = Promise.withResolvers<void>();
        const reports: OpenCodeDiagnostic[] = [];
        const client = createOpenCodeHttpClient({ origin: 'http://127.0.0.1:4096', directory: '/workspace',
          fetch: (url) => String(url).endsWith('/background')
            ? Promise.reject(new TypeError('the connection was reset')) : exchange.promise,
          failures: { enabled: true, report(failure) {
            void failure.diagnostics().then((diagnostic) => { reports.push(diagnostic); });
          } },
        });
        const settlementAt = steps.indexOf(settlement);
        const joined = callers.some((caller) => steps.indexOf(`join ${caller}`) < settlementAt);
        const waitingAfter = (at: number) => callers.some((caller) => steps.indexOf(`join ${caller}`) <= at && steps.indexOf(`leave ${caller}`) > at);
        // No caller here is handed a result, so once one had joined the settlement is reported as the last caller waiting
        // leaves, before it or after it (review 54 A).
        const reportedAt = joined ? steps.findIndex((_, at) => at >= settlementAt && !waitingAfter(at)) : -1;
        for (const [at, step] of steps.entries()) {
          if (step === 'join A') owner.wait(sources.A.signal);
          if (step === 'join B') {
            participant.wait(sources.B.signal);
            owner.include(participant);
          }
          if (step === 'leave A') sources.A.abort();
          if (step === 'leave B') sources.B.abort();
          if (step === 'dispatch') {
            void client.request({ operation, method: 'POST', path: '/api/probe', owner, decided: effect.promise }).catch(() => undefined);
            void client.request({ operation: 'probe.other', method: 'POST', path: '/api/probe', owner: otherOperation,
              decided: effect.promise }).catch(() => undefined);
            void client.request({ operation: 'probe.background', method: 'POST', path: '/api/background',
              owner: openCodeBackgroundWrites, decided: backgroundEffect.promise }).catch(() => undefined);
          }
          if (step === 'reset') exchange.reject(new TypeError('the connection was reset'));
          if (step === 'answer') exchange.resolve(new Response(null, { status: 204 }));
          if (step === 'effect') effect.resolve();
          if (step === settlement) backgroundEffect.resolve();
          await settle();
          const expected = reportedAt !== -1 && at >= reportedAt ? [[operation, outcome, outcome === 'answered' ? 204 : undefined]] : [];
          assert.deepEqual(reports.map(({ operation, outcome, status }) => [operation, outcome, status]), expected,
            `${operation}: ${steps.join(' → ')}`);
        }
        leaveOther();
        client.dispose();
      }
    }
  }
});
