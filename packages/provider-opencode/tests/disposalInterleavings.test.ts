// ------------------------------------------------------------------------------------------------
//                disposalInterleavings.test.ts - Every interleaving of disposal's registry with sessions, closes and probes, against item 7's model (reviews 30 A and 31 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeServerRegistry } from '../src/node/serverRegistry.js';
import { driveDisposal } from './support/disposalDriver.js';
import { disposalViolations, type DisposalScenario, type ReceiptFate, type SessionPlan, type Step, type StopFate } from './support/disposalModel.js';

type SessionKind = Extract<Step, { actor: number }>['kind'];
const DISPOSE: Step = { actor: 'disposal', kind: 'dispose' };
const DEADLINE: Step = { actor: 'disposal', kind: 'deadline' };
const EXITS: Step = { actor: 'opencode', kind: 'exits' };
const PASSES: Step = { actor: 'time', kind: 'passes' };
const PROBE: readonly Step[] = [{ actor: 'probe', kind: 'start' }, { actor: 'probe', kind: 'end' }];
/** Before its close reaches a server: the session's server exits on its own, the application closes it, or both. */
const PRES: readonly (readonly SessionKind[])[] = [[], ['lost'], ['close'], ['lost', 'close'], ['close', 'lost']];
/**
 * Its close: it reaches a server and OpenCode answers its put-back before any deadline, after one, after a retried
 * close's second, or during that retry; close's deadline comes before it reached any; a retried close, its server lost
 * with the put-back open, starts a replacement while disposal drains; the server's event stream drops while the
 * put-back is open, before or after a deadline; or OpenCode, alive throughout, never answers it.
 */
const BODIES: readonly (readonly SessionKind[])[] = [['reach', 'answer'], ['reach', 'deadline', 'answer'],
  ['reach', 'deadline', 'again', 'deadline', 'answer'], ['reach', 'deadline', 'again', 'answer'], ['deadline'],
  ['reach', 'deadline', 'again', 'lost', 'reach', 'answer'], ['reach', 'sse', 'answer'], ['reach', 'deadline', 'sse', 'answer'], ['reach', 'deadline']];
const RECEIPTS: readonly ReceiptFate[] = ['applied', 'refused', 'exit'];
const FATES: readonly StopFate[] = [0, 1, 2, 'always'];

const steps = (actor: number, kinds: readonly SessionKind[]): Step[] => kinds.map((kind) => ({ actor, kind }));
function* merge(a: readonly Step[], b: readonly Step[]): Iterable<Step[]> {
  if (a.length === 0 || b.length === 0) return yield [...a, ...b];
  for (const rest of merge(a.slice(1), b)) yield [a[0]!, ...rest];
  for (const rest of merge(a, b.slice(1))) yield [b[0]!, ...rest];
}
/** `step` at every point of `order`, after `from` if given, or never. */
function* inserted(order: readonly Step[], step: Step, from = -1): Iterable<Step[]> {
  yield [...order];
  for (let at = from + 1; at <= order.length; at += 1) yield [...order.slice(0, at), step, ...order.slice(at)];
}
/** Disposal at every point, its deadline at every point after it or never, then (`exits`) every stopped server's exit anywhere; time passes last. */
function* disposed(order: readonly Step[], exits: boolean): Iterable<Step[]> {
  for (let at = 0; at <= order.length; at += 1) {
    const begun = [...order.slice(0, at), DISPOSE, ...order.slice(at)];
    for (const timed of inserted(begun, DEADLINE, at)) {
      for (const exited of exits ? inserted(timed, EXITS) : [timed]) yield [...exited, PASSES];
    }
  }
}
/** A close's own steps come once it began (the application's close or disposal's), and a probe starts before disposal. */
function valid(order: readonly Step[]): boolean {
  const disposal = order.indexOf(DISPOSE);
  if (order.indexOf(PROBE[0]!) > disposal) return false;
  return order.every((step, index) => {
    if (typeof step.actor !== 'number' || step.kind === 'lost' || step.kind === 'close' || step.kind === 'selected') return true;
    const closed = order.findIndex((other) => other.actor === step.actor && other.kind === 'close');
    return index > (closed >= 0 ? Math.min(closed, disposal) : disposal);
  });
}
const receipts = (body: readonly SessionKind[]) => (body.includes('answer') ? RECEIPTS : RECEIPTS.slice(0, 1));

async function check(scenario: Omit<DisposalScenario, 'order'>, actors: readonly (readonly Step[])[], exits = false): Promise<number> {
  let runs = 0;
  const [first, ...others] = actors;
  const merged = others.reduce<Step[][]>((orders, actor) => orders.flatMap((order) => [...merge(order, actor)]), [[...first!]]);
  for (const order of merged.flatMap((base) => [...disposed(base, exits)]).filter(valid)) {
    const full = { ...scenario, order };
    const violations = disposalViolations(full, await driveDisposal(full));
    assert.deepEqual(violations, [], JSON.stringify({ ...scenario, order: order.map((step) => `${step.actor}:${step.kind}`) }));
    runs += 1;
  }
  return runs;
}

test('one session, its server lost or not and closed by the application or by disposal, its put-back answered, refused or its server '
  + 'gone, before or after close deadlines, a retried close starting a replacement while disposal drains, its event stream lost with the '
  + 'put-back open, every stop fate, disposal and its deadline at every point: item 7 holds', { timeout: 900_000 }, async (t) => {
  let runs = 0;
  for (const pre of PRES) {
    for (const body of BODIES) {
      for (const receipt of receipts(body)) {
        for (const fate of FATES) runs += await check({ sessions: [{ fate, receipt }] }, [steps(0, [...pre, ...body])]);
      }
    }
  }
  t.diagnostic(`${runs} interleavings`);
});

test('a stop that returns before its server\'s exit, which comes at every point after: disposal completes only once it exited', { timeout: 900_000 }, async (t) => {
  let runs = 0;
  for (const pre of PRES.slice(0, 3)) {
    for (const body of [BODIES[0]!, BODIES[1]!, BODIES[5]!, BODIES[6]!]) {
      for (const receipt of ['applied', 'refused'] as const) {
        for (const fate of [0, 1] as const) runs += await check({ sessions: [{ fate, lateExit: true, receipt }] }, [steps(0, [...pre, ...body])], true);
      }
    }
  }
  t.diagnostic(`${runs} interleavings`);
});

test('a session and a probe, either server\'s stops failing once, twice or always, the probe ending at every point, disposal and its '
  + 'deadline at every point: each stop is retried on its own, whatever the other waits for', { timeout: 900_000 }, async (t) => {
  let runs = 0;
  const fates: readonly (readonly [StopFate, StopFate])[] = [[0, 0], ...FATES.slice(1).map((fate) => [0, fate] as const), [1, 0], [2, 0]];
  for (const pre of PRES.slice(0, 2)) {
    for (const body of [BODIES[0]!, BODIES[1]!, BODIES[4]!, BODIES[6]!]) {
      for (const receipt of receipts(body).slice(0, 2)) {
        for (const [fate, probe] of fates) runs += await check({ sessions: [{ fate, receipt }], probe }, [steps(0, [...pre, ...body]), PROBE]);
      }
    }
  }
  t.diagnostic(`${runs} interleavings`);
});

test('two sessions, one\'s put-back open past its deadline while the other\'s server stops, fails once, twice or always, or a retried close '
  + 'of the other starts a replacement whose first stop fails, every interleaving of the two, disposal and its deadline at every point', { timeout: 900_000 }, async (t) => {
  let runs = 0;
  const pairs: readonly (readonly [readonly SessionKind[], readonly SessionKind[], readonly StopFate[]])[] = [
    [['reach', 'deadline', 'answer'], ['reach', 'answer'], FATES], [['reach', 'answer'], ['reach', 'deadline', 'answer'], FATES],
    [['reach', 'deadline', 'answer'], BODIES[5]!, [1, 2]]];
  for (const pres of [[[], []], [['lost'], []]] as const) {
    for (const [first, second, fates] of pairs) {
      for (const receipt of ['applied', 'refused'] as const) {
        for (const fate of fates) {
          const sessions: readonly SessionPlan[] = [{ fate: 0, receipt }, { fate, receipt: 'applied' }];
          runs += await check({ sessions }, [steps(0, [...pres[0], ...first]), steps(1, [...pres[1], ...second])]);
        }
      }
    }
  }
  t.diagnostic(`${runs} interleavings`);
});

test('a session following OpenCode\'s own agent, its catalog unread, its selection answered after close\'s deadline: one unconfirmed '
  + 'notice, then the default\'s not being restored as the only outcome, never restored late', { timeout: 900_000 }, async (t) => {
  let runs = 0;
  const bodies: readonly (readonly SessionKind[])[] = [['close', 'selected', 'reach'], ['close', 'deadline', 'again', 'selected', 'reach'],
    ['close', 'deadline', 'selected', 'again', 'reach'], ['close', 'deadline', 'selected']];
  for (const body of bodies) {
    for (const fate of [0, 1] as const) runs += await check({ sessions: [{ fate, receipt: 'applied', unreadDefault: true, pendingSelection: true }] }, [steps(0, body)]);
  }
  t.diagnostic(`${runs} interleavings`);
});

const quiet = async () => { for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

test('a server registered while the drain waits on another\'s open receipt and an open acquirer, before, between or after they settle: its stop '
  + 'begins at once, whatever the others wait for (review 32 A, a registration\'s wake)', async () => {
  const violations: string[] = [];
  for (const first of ['acquirer', 'receipt'] as const) {
    for (let at = 0; at <= 2; at += 1) {
      const registry = createOpenCodeServerRegistry();
      const [firstExit, secondExit, receipt, acquirer] = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
      const stops: string[] = [];
      registry.register({ exited: firstExit.promise, async stop() { stops.push('first'); firstExit.resolve(); } }).keep(receipt.promise);
      registry.acquiring(acquirer.promise);
      const drained = registry.drain().then(() => 'completed', () => 'failed');
      const settles = first === 'acquirer' ? [acquirer, receipt] : [receipt, acquirer];
      for (let step = 0; step <= 2; step += 1) {
        if (step === at) {
          let admitted = true;
          try {
            registry.register({ exited: secondExit.promise, async stop() { stops.push('second'); secondExit.resolve(); } });
          } catch {
            admitted = false;
          }
          await quiet();
          if (admitted && !stops.includes('second')) violations.push(`${first} first, registered after ${at}: its stop waits on another's`);
        }
        if (step < 2) {
          settles[step]!.resolve();
          await quiet();
        }
      }
      if (await drained !== 'completed') violations.push(`${first} first, registered after ${at}: the drain failed`);
    }
  }
  assert.deepEqual(violations, []);
});

test('a server launched 0 to 12 microtasks after the drain\'s last acquirer settles: refused once sealed, or stopped by the drain, which then '
  + 'completes; never admitted and left running, and the drain never fails with nothing failed (review 32 A, the seal\'s one step)', async () => {
  const violations: string[] = [];
  for (let hops = 0; hops <= 12; hops += 1) {
    const registry = createOpenCodeServerRegistry();
    const acquirer = Promise.withResolvers<void>();
    registry.acquiring(acquirer.promise);
    const drained = registry.drain().then(() => 'completed', () => 'failed');
    acquirer.resolve();
    for (let hop = 0; hop < hops; hop += 1) await Promise.resolve();
    const exit = Promise.withResolvers<void>();
    let stopped = false;
    let fate = 'admitted';
    try {
      registry.register({ exited: exit.promise, async stop() { stopped = true; exit.resolve(); } });
    } catch (error) {
      fate = (error as { reasonCode?: string }).reasonCode ?? 'refused';
    }
    const result = await drained;
    await quiet();
    if (result !== 'completed') violations.push(`${hops} microtasks: the drain ${result} with nothing failed (${fate})`);
    if (fate === 'admitted' && !stopped) violations.push(`${hops} microtasks: admitted, never stopped`);
    if (fate !== 'admitted' && fate !== 'opencode_instance_disposed') violations.push(`${hops} microtasks: refused as ${fate}`);
  }
  assert.deepEqual(violations, []);
});
