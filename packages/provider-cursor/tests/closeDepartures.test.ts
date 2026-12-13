// ------------------------------------------------------------------------------------------------
//                closeDepartures.test.ts - A caller who leaves an operation keeps its late outcome however soon close follows
// ------------------------------------------------------------------------------------------------
// An application that aborts a sent archive, settings reload or summarize is owed its late outcome, reported once,
// whether it calls close in the same step, a few microtasks later, after the receipt or after a macrotask. A close
// with no caller abort, including the registry's session close, joins the write and nothing is reported late. A
// summarize item still open when close begins completes exactly once on each route.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createCursorProviderDriver, type CursorProviderOptions } from '../src/node/index.js';
import { collect, definition, fakeKey, open, turn } from './support.js';
import { local } from './support/installed.js';

async function onRoute(route: 'driver' | 'registry', options: CursorProviderOptions) {
  if (route === 'registry') { const { instance, registry } = await open(options); return { instance, dispose: () => registry.dispose() }; }
  const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, ...options }).materialize(definition);
  return { instance, dispose: () => instance.dispose() };
}
// When the application calls close: without aborting its caller, or that many microtask hops after the abort,
// once the receipt resolved, or a macrotask later.
const departures = ['no abort', 0, 1, 2, 3, 'receipt', 'macrotask'] as const;
const late = { archive: 'cursor_unawaited_call_completed', 'reload-settings': 'cursor_unawaited_call_completed',
  summarize: 'cursor_unawaited_call_canceled' } as const;

for (const route of ['driver', 'registry'] as const) {
  for (const operation of ['archive', 'reload-settings', 'summarize'] as const) {
    test(`${route} ${operation}: close joins only a write whose caller stayed, however soon it follows an abort`, { timeout: 60_000 }, async t => {
      const rows: string[] = [];
      for (const departure of departures) {
        const reports: string[] = [];
        const entered = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<void>();
        const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
          checkpoint: true, async summarize(send) { await send({ type: 'summary-started' }); entered.resolve(); await answer.promise; } });
        const sdk = await app.sdk();
        const archive = sdk.Agent.archive!;
        const { instance, dispose } = await onRoute(route, { settingSources: [],
          onDiagnostic({ reasonCode }) { if (reasonCode.startsWith('cursor_unawaited')) reports.push(reasonCode); },
          sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent,
            async archive(id) { entered.resolve(); await answer.promise; return archive(id); },
            async create(options) {
              const agent = await sdk.Agent.create(options);
              return Object.assign(agent, { async reload() { entered.resolve(); await answer.promise; } });
            } } }) });
        try {
          const session = await instance.adapter.createSession(app.input);
          await collect(session.startTurn(turn).outputs);
          if (session.operations.kind !== 'supported') throw new Error('operations required');
          const caller = new AbortController();
          const receipt = Promise.resolve(session.operations.invokeOperation({
            invocation: { invocationId: parseAgentOperationInvocationId(`${operation}:${departure}`),
              operationId: parseAgentOperationId(`cursor-${operation}`), expectedRevision: 1, values: [] },
            observationTurnId: parseAgentTurnId(`turn:${operation}-${departure}`), signal: caller.signal, onOutput() {},
          })).then(value => value.status, (error: Error) => error.name);
          await entered.promise;
          if (departure !== 'no abort') caller.abort();
          if (departure === 'receipt') await receipt;
          else if (departure === 'macrotask') await tick();
          else if (typeof departure === 'number') for (let hop = 0; hop < departure; hop++) await Promise.resolve();
          const closing = Promise.resolve(session.close({ reason: 'other' }));
          await tick();
          answer.resolve();
          await closing;
          for (let round = 0; round < 5; round++) await tick();
          rows.push(`${departure}: ${await receipt}, ${reports.join(' + ') || 'joined by close'}`);
        } finally { answer.resolve(); await dispose(); }
      }
      assert.deepEqual(rows, departures.map(departure => departure === 'no abort'
        ? `${departure}: accepted, joined by close` : `${departure}: accepted, ${late[operation]}`));
    });
  }

  // Review 54 A's class: a summarize item still open when close begins completes once. The raw driver publishes
  // Cursor's canceled completion before close returns; the registry completes it at its stop and refuses the rest.
  for (const caller of ['departed', 'waiting'] as const) {
    test(`${route} a summarize item open when close begins completes once, its caller ${caller}`, { timeout: 30_000 }, async t => {
      const entered = Promise.withResolvers<void>();
      const hold = Promise.withResolvers<void>();
      const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
        checkpoint: true, async summarize(send) { await send({ type: 'summary-started' }); entered.resolve(); await hold.promise; } });
      const { instance, dispose } = await onRoute(route, { settingSources: [], sdk: app.sdk });
      try {
        const session = await instance.adapter.createSession(app.input);
        await collect(session.startTurn(turn).outputs);
        if (session.operations.kind !== 'supported') throw new Error('operations required');
        const outputs: string[] = [];
        const signal = new AbortController();
        const receipt = Promise.resolve(session.operations.invokeOperation({
          invocation: { invocationId: parseAgentOperationInvocationId(`summarize:open-${caller}`),
            operationId: parseAgentOperationId('cursor-summarize'), expectedRevision: 1, values: [] },
          observationTurnId: parseAgentTurnId(`turn:summarize-open-${caller}`), signal: signal.signal,
          onOutput(output) {
            if (output.kind === 'event') outputs.push(output.event.type === 'item.completed' ? `item.completed ${output.event.payload.status}` : output.event.type);
          },
        }));
        await entered.promise;
        for (let round = 0; round < 5 && !outputs.length; round++) await tick();
        if (caller === 'departed') signal.abort();
        const closing = Promise.resolve(session.close({ reason: 'other' })).then(() => { outputs.push('close returned'); });
        await tick();
        hold.resolve();
        await closing;
        assert.equal((await receipt).status, 'accepted');
        for (let round = 0; round < 5; round++) await tick();
        assert.deepEqual(outputs, route === 'driver' ? ['item.started', 'item.completed canceled', 'usage.observed', 'close returned']
          : ['item.started', 'item.completed canceled', 'close returned']);
      } finally { hold.resolve(); await dispose(); }
    });
  }
}
