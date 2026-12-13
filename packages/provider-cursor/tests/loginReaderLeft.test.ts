// ------------------------------------------------------------------------------------------------
//                loginReaderLeft.test.ts - A login's outcome reaches its reader, or one report of it when none is left
// ------------------------------------------------------------------------------------------------
// Through the installed SDK's own browser login, polling a loopback backend that never approves. A waiting cancel
// caller receives the cancel's definitive receipt once Cursor confirms. The attempt's outcome reaches its reader
// exactly once or, when no reader is left (returned before the cancel, or held through it and returned unread), one
// late report of its real outcome, `canceled` or `expired`; never both. The cancel's receipt is the cancel's own and
// carries no login outcome: a cancel caller who leaves first receives `accepted`, and a returned reader is still
// reported. On the registry the runtime's own report of a terminal it pulled counts as well.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createCursorProviderDriver, type CursorProviderOptions } from '../src/node/index.js';
import { definition, open } from './support.js';
import { runtimeTerminalReports } from './support/runtimeReader.js';

async function materialize(route: 'driver' | 'registry', options: CursorProviderOptions) {
  if (route === 'registry') { const { instance, registry } = await open(options); return { instance, dispose: () => registry.dispose() }; }
  const instance = await createCursorProviderDriver(options).materialize(definition);
  return { instance, dispose: () => instance.dispose() };
}
const settle = async (work: Promise<unknown> | unknown) => Promise.resolve(work)
  .then(value => (value as { status?: string }).status, (error: Error) => error?.name ?? String(error));
const terminalOf = (result: IteratorResult<AgentProviderOutput>) => result.done ? 'done'
  : result.value.kind === 'authentication' ? result.value.progress.status : result.value.kind;

const shapes = ['reader waiting', 'reader idle, reads after', 'reader idle, returns after', 'reader returned first',
  'reader returned first, cancel caller aborts', 'cancel before dispatch', 'cancel caller aborts', 'two cancels, one aborts',
  'expired, reader idle, returns after'] as const;
const cancelReceipts = (shape: typeof shapes[number]) => shape.endsWith('cancel caller aborts') ? ['accepted']
  : shape === 'two cancels, one aborts' ? ['accepted', 'completed'] : shape === 'cancel before dispatch' ? ['canceled']
  : shape.startsWith('expired') ? [] : ['completed'];

for (const route of ['driver', 'registry'] as const) {
  test(`${route} a login's outcome reaches its reader, or one report of it when no reader is left`, { timeout: 60_000 }, async () => {
    const rows: string[] = [];
    for (const shape of shapes) {
      const polled = Promise.withResolvers<void>();
      const server = http.createServer((request, response) => { if (request.url === '/auth/poll') polled.resolve(); response.writeHead(404).end(); });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const previous = process.env.CURSOR_BACKEND_URL;
      process.env.CURSOR_BACKEND_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const reports: string[] = [];
      const { instance, dispose } = await materialize(route, { credentials: 'harness-login', settingSources: [],
        onDiagnostic({ reasonCode, fieldPath }) { if (fieldPath === 'auth.login' && reasonCode.startsWith('cursor_unawaited')) reports.push(reasonCode); } });
      try {
        const auth = instance.adapter.authentication;
        if (auth.kind !== 'supported') throw new Error('login required');
        const attemptId = `login-left:${route}:${shape.replaceAll(/[ ,]+/gu, '-')}`;
        const expiring = shape.startsWith('expired');
        const iterator = auth.start({ attemptId, flow: 'browser',
          ...(expiring ? { deadlineAt: new Date(Date.now() + 1_000).toISOString() } : {}) })[Symbol.asyncIterator]();
        let terminal = 'none';
        const cancels: Promise<unknown>[] = [];
        const callers = [new AbortController(), new AbortController()];
        const cancel = (index: number) => cancels.push(settle(auth.cancel({ attemptId, signal: callers[index]!.signal })));
        if (shape === 'cancel before dispatch') {
          cancel(0);
          for (let result = await iterator.next(); !result.done; result = await iterator.next()) terminal = terminalOf(result);
        } else {
          assert.equal(terminalOf(await iterator.next()), 'awaiting_user');
          await polled.promise;
          if (shape.startsWith('reader returned first')) await iterator.return?.();
          const reading = shape === 'reader waiting' || shape === 'cancel caller aborts' || shape === 'two cancels, one aborts';
          const read = reading ? iterator.next().then(result => { terminal = terminalOf(result); }) : undefined;
          if (expiring) await new Promise(resolve => setTimeout(resolve, 1_600));
          else cancel(0);
          if (shape === 'two cancels, one aborts') cancel(1);
          // The cancel caller leaves before Cursor confirms: Cursor's poll answers its abort a few hops later.
          if (shape.endsWith('cancel caller aborts') || shape === 'two cancels, one aborts') callers[0]!.abort();
          await Promise.all(cancels);
          await read;
          if (shape === 'reader idle, reads after') terminal = terminalOf(await iterator.next());
          if (shape.endsWith('returns after')) await iterator.return?.();
        }
        const receipts = await Promise.all(cancels);
        for (let round = 0; round < 20; round++) await tick();
        await new Promise(resolve => setTimeout(resolve, 50));
        const delivered = terminal !== 'none' && terminal !== 'done' ? 1 : 0;
        const runtime = runtimeTerminalReports(attemptId);
        rows.push(`${shape}: cancel=${JSON.stringify(receipts)} terminal=${terminal} late=${JSON.stringify(reports)} runtime=${runtime} observed=${delivered + reports.length + runtime}`);
      } finally {
        await dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        if (previous === undefined) delete process.env.CURSOR_BACKEND_URL; else process.env.CURSOR_BACKEND_URL = previous;
      }
    }
    const outcomeOf = (shape: typeof shapes[number]) => shape.startsWith('expired') ? 'expired' : 'canceled';
    const unread = (shape: typeof shapes[number]) => shape.startsWith('reader returned first') || shape.endsWith('returns after');
    assert.deepEqual(rows, shapes.map(shape => `${shape}: cancel=${JSON.stringify(cancelReceipts(shape))} `
      + `terminal=${unread(shape) ? 'none' : outcomeOf(shape)} late=${JSON.stringify(unread(shape) ? [`cursor_unawaited_call_${outcomeOf(shape)}`] : [])} `
      + 'runtime=0 observed=1'));
  });
}
