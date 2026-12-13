// ------------------------------------------------------------------------------------------------
//                ownDepartures.test.ts - A caller who left on its own keeps its one late report whatever follows
// ------------------------------------------------------------------------------------------------
// The moment a caller leaves decides. A turn reader that returns with its prompt's answer still in flight, and an
// interrupt caller who aborts before any close or disposal joined its cancel, are each owed exactly one late report,
// whether a close's caller stays or leaves, the registry closes the session itself, or the instance is disposed. An
// interrupt caller who aborts after close joined its cancel leaves it to close: nothing is reported while a close
// caller waits, and close's callers who all leave get one report of close's outcome. Controls: an interrupt caller
// still waiting receives the turn's end, and a reader still reading when the registry's close stops it hands its
// prompt to that close, whose caller then decides it.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { collect, turn } from './support.js';
import { closeWith, gatedCursor, outcome } from './support/gatedCursor.js';

for (const route of ['registry', 'driver'] as const) {
  const endings = route === 'registry' ? ['automatic close only', 'close stays', 'close leaves'] as const
    : ['close stays', 'close leaves', 'disposal'] as const;
  test(`${route} a reader returned with its prompt's answer in flight gets one late report`, { timeout: 60_000 }, async t => {
    const rows: string[] = [];
    for (const ending of endings) {
      const cursor = await gatedCursor(t, route, ['prompt']);
      try {
        const session = await cursor.instance.adapter.createSession(cursor.app.input);
        const reader = session.startTurn(turn).outputs[Symbol.asyncIterator]();
        const first = reader.next().catch(() => undefined);
        await cursor.entered.promise;
        await cursor.reached('prompt taken');
        // On the registry this return makes the runtime close the session itself.
        await reader.return?.();
        await first;
        await tick();
        const closing = ending === 'disposal' ? outcome(cursor.dispose()) : ending === 'automatic close only' ? Promise.resolve('-')
          : closeWith(session, ending === 'close leaves');
        await tick();
        cursor.gates.prompt.resolve();
        const closed = await closing;
        await cursor.settled();
        rows.push(`${ending}: close=${closed} prompt=${cursor.count('agent.send')} closeOwn=${cursor.closeOwn()} distinct=${cursor.distinct()}`);
      } finally { cursor.release(); await cursor.dispose(); }
    }
    // Close's own writes report once only to a close caller who left (the 09:37 ruling).
    assert.deepEqual(rows.map(row => row.replace(/close=\S+ /u, '')), endings.map(ending =>
      `${ending}: prompt=1 closeOwn=${ending === 'close leaves' ? 1 : 0} distinct=true`), rows.join('\n'));
  });

  test(`${route} an interrupt whose caller left on its own keeps its report through close or disposal`, { timeout: 120_000 }, async t => {
    const rows: string[] = [];
    const expected: string[] = [];
    for (const caller of ['left', 'leaves after close joined', 'waits'] as const) for (const ending of ['close stays', 'close leaves', 'disposal'] as const) {
      const cursor = await gatedCursor(t, route, ['cancel', 'close']);
      try {
        const session = await cursor.instance.adapter.createSession(cursor.app.input);
        const reading = collect(session.startTurn(turn).outputs).catch(() => []);
        await cursor.entered.promise;
        await cursor.reached('prompt answered');
        if (session.interruption.kind !== 'supported') throw new Error('interruption required');
        const signal = new AbortController();
        const interrupt = outcome(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested', signal: signal.signal }));
        await cursor.reached('run.cancel sent');
        if (caller === 'left') { signal.abort(); await interrupt; }
        const closing = ending === 'disposal' ? outcome(cursor.dispose()) : closeWith(session, ending === 'close leaves');
        // Close or disposal has joined the cancel once it closes the agent.
        if (caller === 'leaves after close joined') {
          await cursor.reached('agent close sent');
          signal.abort();
          await interrupt;
        }
        await tick();
        // Cursor answers the agent close first, so the cancel settles last, as the rows below expect.
        cursor.gates.close.resolve();
        await cursor.reached('agent close answered');
        cursor.gates.cancel.resolve();
        const closed = await closing;
        const receipt = await interrupt;
        await reading;
        await cursor.settled();
        rows.push(`interrupt ${caller}, ${ending}: interrupt=${receipt} cancel=${cursor.count('run.cancel')} `
          + `agentClose=${cursor.count('agent.[Symbol.asyncDispose]')} prompt=${cursor.count('agent.send')} distinct=${cursor.distinct()} (close=${closed})`);
        // The interrupt's own report, or none once its waiting caller received the turn's end. A close caller who
        // leaves is owed one report of close's outcome: carried on the agent close when the cancel is the interrupt's,
        // and on the cancel, which settles last, when close had joined it first. The reading turn's prompt is the
        // registry close's, reported only when its caller left.
        const left = caller === 'left';
        const joinedFirst = caller === 'leaves after close joined';
        const closeLeaves = ending === 'close leaves';
        expected.push(`interrupt ${caller}, ${ending}: interrupt=${JSON.stringify({ status: caller === 'waits' ? 'canceled' : 'accepted' })} `
          + `cancel=${left || (joinedFirst && closeLeaves) ? 1 : 0} agentClose=${closeLeaves && !joinedFirst ? 1 : 0} `
          + `prompt=${route === 'registry' && closeLeaves ? 1 : 0} distinct=true (close=${closed})`);
      } finally { cursor.release(); await cursor.dispose(); }
    }
    assert.deepEqual(rows, expected);
  });

  // Nothing held: Cursor's own cancel answer arrives after the close or disposal the application calls in the same job.
  test(`${route} an interrupt caller who leaves just before close or disposal gets one report, nothing held`, { timeout: 60_000 }, async t => {
    const rows: string[] = [];
    for (const when of ['same job', 'after the cancel was sent'] as const) for (const ending of ['close stays', 'disposal'] as const) {
      const cursor = await gatedCursor(t, route, []);
      try {
        const session = await cursor.instance.adapter.createSession(cursor.app.input);
        const reading = collect(session.startTurn(turn).outputs).catch(() => []);
        await cursor.entered.promise;
        await cursor.reached('prompt answered');
        if (session.interruption.kind !== 'supported') throw new Error('interruption required');
        const signal = new AbortController();
        const interrupt = outcome(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested', signal: signal.signal }));
        if (when === 'after the cancel was sent') await cursor.reached('run.cancel sent');
        signal.abort();
        const closing = ending === 'disposal' ? outcome(cursor.dispose()) : closeWith(session, false);
        const receipt = await interrupt;
        await closing;
        await reading;
        await cursor.settled();
        rows.push(`${when}, ${ending}: interrupt=${receipt} cancel=${cursor.count('run.cancel')} distinct=${cursor.distinct()}`);
      } finally { cursor.release(); await cursor.dispose(); }
    }
    assert.deepEqual(rows, ['same job', 'after the cancel was sent'].flatMap(when => ['close stays', 'disposal'].map(ending =>
      `${when}, ${ending}: interrupt=${JSON.stringify({ status: 'accepted' })} cancel=1 distinct=true`)));
  });
}
