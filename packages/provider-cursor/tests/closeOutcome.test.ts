// ------------------------------------------------------------------------------------------------
//                closeOutcome.test.ts - Close's own writes owe a caller who leaves one report of close's outcome
// ------------------------------------------------------------------------------------------------
// Close's own writes (the run's cancel and the agent close) are observed by close. A close caller who leaves before
// they settle, or receives close's deadline result, is owed one late report of close's outcome, never one per write
// and never none. On the registry this holds when the application's close joins the close the runtime began after a
// turn reader returned (review 54 C). A write handed to close keeps its own report.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { collect, turn } from './support.js';
import { closeWith, gatedCursor, outcome } from './support/gatedCursor.js';

for (const route of ['registry', 'driver'] as const) {
  for (const cancel of ['answered as the SDK does', 'answered late'] as const) {
    for (const leaves of [true, false]) {
      test(`${route} reader returned mid-turn, then close; Cursor's cancel ${cancel}; close's caller ${leaves ? 'leaves' : 'waits'}`, { timeout: 30_000 }, async t => {
        const cursor = await gatedCursor(t, route, cancel === 'answered late' ? ['cancel'] : []);
        try {
          const session = await cursor.instance.adapter.createSession(cursor.app.input);
          const reader = session.startTurn(turn).outputs[Symbol.asyncIterator]();
          assert.equal((await reader.next()).done, false);
          await cursor.entered.promise;
          await reader.return?.();
          const caller = new AbortController();
          const closing = outcome(session.close({ reason: 'other', signal: caller.signal }));
          if (leaves) caller.abort();
          await tick();
          cursor.gates.cancel.resolve();
          const closed = await closing;
          await cursor.settled();
          assert.deepEqual({ prompt: cursor.count('agent.send'), closeOwn: cursor.closeOwn(), distinct: cursor.distinct() },
            { prompt: 1, closeOwn: leaves ? 1 : 0, distinct: true }, `close=${closed} reports=${JSON.stringify(cursor.reports)}`);
        } finally { cursor.release(); await cursor.dispose(); }
      });
    }
  }

  test(`${route} close's caller leaving before close's own writes settle is reported once`, { timeout: 60_000 }, async t => {
    for (const order of ['cancel first', 'agent close first'] as const) {
      const cursor = await gatedCursor(t, route, ['cancel', 'close']);
      try {
        const session = await cursor.instance.adapter.createSession(cursor.app.input);
        const reading = collect(session.startTurn(turn).outputs).catch(() => []);
        await cursor.entered.promise;
        await cursor.reached('prompt answered');
        const closed = await closeWith(session, true);
        await cursor.reached('run.cancel sent');
        for (const gate of order === 'cancel first' ? ['cancel', 'close'] as const : ['close', 'cancel'] as const) {
          cursor.gates[gate].resolve();
          await cursor.reached(gate === 'cancel' ? 'run.cancel answered' : 'agent close answered');
        }
        await reading;
        await cursor.settled();
        // The registry's close stopped a reading turn, so its prompt was close's, and close's caller left.
        assert.deepEqual({ closeOwn: cursor.closeOwn(), prompt: cursor.count('agent.send'), distinct: cursor.distinct() },
          { closeOwn: 1, prompt: route === 'registry' ? 1 : 0, distinct: true }, `${order}: close=${closed} reports=${JSON.stringify(cursor.reports)}`);
      } finally { cursor.release(); await cursor.dispose(); }
    }
  });

  test(`${route} close-owned work settling after close returned at its deadline gets one late report`, { timeout: 60_000 }, async t => {
    for (const work of ['running turn', 'archive handed to close'] as const) {
      const cursor = await gatedCursor(t, route, work === 'running turn' ? ['cancel', 'close'] : ['archive', 'close'], { closeTimeoutMs: 300 });
      try {
        const session = await cursor.instance.adapter.createSession(cursor.app.input);
        let receipt: Promise<string> = Promise.resolve('-');
        let reading: Promise<unknown> = Promise.resolve();
        if (work === 'running turn') {
          reading = collect(session.startTurn(turn).outputs).catch(() => []);
          await cursor.entered.promise;
        } else {
          cursor.end.resolve();
          await collect(session.startTurn(turn).outputs);
          if (session.operations.kind !== 'supported') throw new Error('operations required');
          receipt = outcome(session.operations.invokeOperation({
            invocation: { invocationId: parseAgentOperationInvocationId('archive:deadline'), operationId: parseAgentOperationId('cursor-archive'),
              expectedRevision: 1, values: [] },
            observationTurnId: parseAgentTurnId('turn:archive-deadline'), signal: new AbortController().signal }));
          await cursor.reached('archive sent');
        }
        const closed = await closeWith(session, false);
        assert.match(closed, /owed/u);
        cursor.release();
        await reading;
        await cursor.settled();
        assert.deepEqual({ closeOwn: cursor.closeOwn(), archive: cursor.count('Agent.archive'), distinct: cursor.distinct() },
          { closeOwn: 1, archive: work === 'running turn' ? 0 : 1, distinct: true }, `${work}: receipt=${await receipt} reports=${JSON.stringify(cursor.reports)}`);
      } finally { cursor.release(); await cursor.dispose(); }
    }
  });
}
