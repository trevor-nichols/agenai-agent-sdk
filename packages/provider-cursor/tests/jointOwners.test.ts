// ------------------------------------------------------------------------------------------------
//                jointOwners.test.ts - Close and disposal joined to one write observe its settlement once, together
// ------------------------------------------------------------------------------------------------
// Close's own writes, the run's cancel and the agent close, can also be joined by the instance's disposal and by a
// second close. Their callers are the write's joint owners. While any owner's caller still waits, that caller
// receives the settlement and nothing is reported. One report follows only when every owner's caller left first, and
// a deadline return counts as leaving (review 55 C). On the registry the prompt its stop handed to close keeps its own
// report once close's callers have all left.

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { collect, turn } from './support.js';
import { gatedCursor, outcome, type CursorRoute } from './support/gatedCursor.js';

type Cursor = Awaited<ReturnType<typeof gatedCursor>>;
type Session = Awaited<ReturnType<Cursor['instance']['adapter']['createSession']>>;
type Held = Parameters<typeof gatedCursor>[2];
const bothHeld: Held = ['cancel', 'close'];

const close = (session: Session, signal?: AbortSignal) => outcome(session.close({ reason: 'other', ...(signal ? { signal } : {}) }));
// The raw driver's `{ cleanup }` and the registry's `undefined`, cleanup debt or a departed caller's `AbortError`.
const settled = (result: string) => result === '{"cleanup":"completed"}' || result === '"undefined"' ? 'completed'
  : /owed/u.test(result) ? 'owed' : result === 'AbortError' ? 'aborted' : result;
// A close caller who left: its own abort, or its deadline's `owed`.
const closed = (result: string) => ['owed', 'aborted'].includes(settled(result)) ? 'left' : settled(result);

// A turn whose prompt Cursor answered, still running when close comes.
async function running(cursor: Cursor) {
  const session = await cursor.instance.adapter.createSession(cursor.app.input);
  const reading = collect(session.startTurn(turn).outputs).catch(() => []);
  await cursor.entered.promise;
  await cursor.reached('prompt answered');
  return { session, reading };
}

// Releases every held answer, then waits until Cursor has answered everything the provider awaits.
async function tally(cursor: Cursor, reading: Promise<unknown>) {
  cursor.release();
  await reading;
  await cursor.settled();
  return `closeOwn=${cursor.closeOwn()} prompt=${cursor.count('agent.send')} distinct=${cursor.distinct()}`;
}

async function row(t: TestContext, route: CursorRoute, held: Held, limits: { closeTimeoutMs?: number; disposeTimeoutMs?: number },
  scenario: (cursor: Cursor, session: Session) => Promise<readonly string[]>) {
  const cursor = await gatedCursor(t, route, held, limits);
  try {
    const { session, reading } = await running(cursor);
    const results = await scenario(cursor, session);
    return `${results.join(' ')} ${await tally(cursor, reading)}`;
  } finally { cursor.release(); await cursor.dispose(); }
}

for (const route of ['driver', 'registry'] as const) {
  // Review 55 C's rows: on r64, disposal's deadline handed close's own writes to a report while close's caller waited.
  test(`${route} close's caller waits while disposal returns at its deadline: close receives, nothing is reported`, { timeout: 120_000 }, async t => {
    const rows: string[] = [];
    const expected: string[] = [];
    for (const [label, held] of [['held', bothHeld], ['nothing held', []]] as const) for (const deadline of [0, 1, 5]) {
      rows.push(`${label} ${deadline}: ${await row(t, route, held, { disposeTimeoutMs: deadline }, async (cursor, session) => {
        const closing = close(session);
        await tick();
        const disposed = settled(await outcome(cursor.dispose()));
        cursor.release();
        // Offline, Cursor answers after a deadline this short; a held answer always does.
        return [`close=${closed(await closing)}`, `dispose=${label === 'held' ? disposed : '-'}`];
      })}`);
      expected.push(`${label} ${deadline}: close=completed dispose=${label === 'held' ? 'owed' : '-'} closeOwn=0 prompt=0 distinct=true`);
    }
    assert.deepEqual(rows, expected);
  });

  // The mirror: disposal begins while close's caller waits, so disposal owns close's attempt with it, as a second close
  // would, and receives its writes however far Cursor got. Offline Cursor answers the agent close within a tick of
  // close; against cloud Cursor the cancel answers and the turn ends while the agent close still runs.
  test(`${route} close's caller leaves while disposal's caller waits: disposal receives, close's writes are not reported`, { timeout: 90_000 }, async t => {
    const rows: string[] = [];
    const expected: string[] = [];
    const shapes = [
      ['held, 55 C\'s steps', bothHeld],
      ['nothing held, 55 C\'s steps', []],
      ['nothing held, one job', []],
      ['agent close held, the turn ended first', ['close']],
    ] as const;
    for (const [label, held] of shapes) {
      rows.push(`${label}: ${await row(t, route, held, {}, async (cursor, session) => {
        const caller = new AbortController();
        const closing = close(session, caller.signal);
        if (label === 'agent close held, the turn ended first') await cursor.settled();
        if (label !== 'nothing held, one job') await tick();
        const disposing = outcome(cursor.dispose());
        if (label !== 'nothing held, one job') await tick();
        caller.abort();
        const left = closed(await closing);
        cursor.release();
        return [`close=${left}`, `dispose=${settled(await disposing)}`];
      })}`);
      // The registry's prompt, handed to close, is its own write: reported once close's caller left before the turn ended.
      const prompt = route === 'registry' && label !== 'agent close held, the turn ended first' ? 1 : 0;
      // The registry's disposal reaches Cursor after the job that called it, so a close caller who left in that job
      // left before disposal began, and keeps its one report.
      const closeOwn = route === 'registry' && label === 'nothing held, one job' ? 1 : 0;
      expected.push(`${label}: close=left dispose=completed closeOwn=${closeOwn} prompt=${prompt} distinct=true`);
    }
    assert.deepEqual(rows, expected);
  });

  // The departure moment: a close caller who left before disposal began keeps its one report of close's outcome.
  test(`${route} close's caller leaving before disposal begins keeps one report`, { timeout: 60_000 }, async t => {
    const result = await row(t, route, [], {}, async (cursor, session) => {
      const caller = new AbortController();
      const closing = close(session, caller.signal);
      caller.abort();
      const left = closed(await closing);
      return [`close=${left}`, `dispose=${settled(await outcome(cursor.dispose()))}`];
    });
    assert.equal(result, `close=left dispose=completed closeOwn=1 prompt=${route === 'registry' ? 1 : 0} distinct=true`);
  });

  // Every owner's caller left before Cursor answered: exactly one report of close's outcome, whichever joined first.
  test(`${route} every owner leaving before Cursor answers gets exactly one report`, { timeout: 120_000 }, async t => {
    const rows: string[] = [];
    const cases = [
      ['close leaves, then disposal at its deadline', { disposeTimeoutMs: 5 }],
      ['disposal at its deadline, then a close that leaves', { disposeTimeoutMs: 5 }],
      ['close and disposal each at its deadline', { closeTimeoutMs: 5, disposeTimeoutMs: 5 }],
    ] as const;
    for (const [label, limits] of cases) {
      rows.push(`${label}: ${await row(t, route, bothHeld, limits, async (cursor, session) => {
        const caller = new AbortController();
        const leaves = label !== 'close and disposal each at its deadline';
        let closing: Promise<string> | undefined;
        if (label !== 'disposal at its deadline, then a close that leaves') closing = close(session, leaves ? caller.signal : undefined);
        await tick();
        const disposing = outcome(cursor.dispose());
        await tick();
        closing ??= close(session, caller.signal);
        await tick();
        if (leaves) caller.abort();
        return [`close=${closed(await closing)}`, `dispose=${settled(await disposing)}`];
      })}`);
    }
    // The registry's prompt, handed to close, is its own write.
    const prompt = route === 'registry' ? 1 : 0;
    assert.deepEqual(rows, cases.map(([label]) => `${label}: close=left dispose=owed closeOwn=1 prompt=${prompt} distinct=true`));
  });

  test(`${route} every owner leaving before Cursor answers, nothing held: one report if disposal left first`, { timeout: 60_000 }, async t => {
    let disposed = '';
    const result = await row(t, route, [], { disposeTimeoutMs: 0 }, async (cursor, session) => {
      const caller = new AbortController();
      const closing = close(session, caller.signal);
      const disposing = outcome(cursor.dispose());
      caller.abort();
      disposed = settled(await disposing);
      return [`close=${closed(await closing)}`];
    });
    // Disposal receives the settlement if Cursor answers before its zero deadline fires; otherwise every owner left.
    const prompt = route === 'registry' ? 1 : 0;
    assert.equal(result, `close=left closeOwn=${disposed === 'owed' ? 1 : 0} prompt=${prompt} distinct=true`, `dispose=${disposed}`);
  });

  // A second close joins the first close's attempt alongside disposal: all three callers are owners.
  test(`${route} a second close joining the first alongside disposal`, { timeout: 120_000 }, async t => {
    const rows: string[] = [];
    // Each case: the two close callers' leaving, disposal's deadline (none: it waits), and close's own reports.
    const cases = [
      ['first waits, second leaves, disposal at its deadline', [false, true], 5, 0],
      ['both leave, disposal at its deadline', [true, true], 5, 1],
      ['first leaves, second and disposal wait', [true, false], undefined, 0],
    ] as const;
    for (const [label, leaving, deadline] of cases) {
      rows.push(`${label}: ${await row(t, route, bothHeld, deadline === undefined ? {} : { disposeTimeoutMs: deadline }, async (cursor, session) => {
        const callers = leaving.map(() => new AbortController());
        const closings = callers.map((caller, index) => close(session, leaving[index] ? caller.signal : undefined));
        await tick();
        const disposing = outcome(cursor.dispose());
        await tick();
        callers.forEach((caller, index) => { if (leaving[index]) caller.abort(); });
        if (deadline !== undefined) await disposing;
        cursor.release();
        const results = await Promise.all(closings.map(async closing => closed(await closing)));
        return [`closes=${results.join(',')}`, `dispose=${settled(await disposing)}`];
      })}`);
    }
    // A close caller that leaves hands the registry's prompt its own report only once no close caller still waits.
    assert.deepEqual(rows, cases.map(([label, leaving, deadline, closeOwn]) =>
      `${label}: closes=${leaving.map(left => left ? 'left' : 'completed').join(',')} dispose=${deadline === undefined ? 'completed' : 'owed'} `
      + `closeOwn=${closeOwn} prompt=${route === 'registry' && leaving.every(Boolean) ? 1 : 0} distinct=true`));
  });
}
