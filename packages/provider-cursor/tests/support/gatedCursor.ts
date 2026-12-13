// ------------------------------------------------------------------------------------------------
//                gatedCursor.ts - The installed SDK's offline Cursor, with chosen native answers held by the test
// ------------------------------------------------------------------------------------------------
// Each gate holds one native answer after Cursor received the call: the prompt's (`agent.send` returning its run),
// the run's cancel, the agent close, and `Agent.archive`. The scripted turn writes once, then runs until its cancel.
// The SDK calls the provider awaits here (`Agent.create`, `Cursor.models.list`, `agent.send`, the run's `wait`,
// `stream` reads and `cancel`, the agent close and `Agent.archive`) are tracked until they settle.

import type { TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createCursorProviderDriver, type CursorProviderOptions } from '../../src/node/index.js';
import { definition, fakeKey, open } from '../support.js';
import { local } from './installed.js';

export type CursorRoute = 'driver' | 'registry';
type Gate = 'prompt' | 'cancel' | 'close' | 'archive';
const gateNames = ['prompt', 'cancel', 'close', 'archive'] as const;
type Call = { at?: Gate };

export const outcome = (work: Promise<unknown> | unknown) => Promise.resolve(work)
  .then(value => JSON.stringify(value ?? 'undefined'), (error: Error) => error.name);

/** Closes with a caller that waits, or one whose signal aborts a macrotask later, before close returns. */
export async function closeWith(session: { close(input: { reason: 'other'; signal?: AbortSignal }): unknown }, leaves: boolean) {
  const caller = new AbortController();
  const closing = outcome(session.close({ reason: 'other', ...(leaves ? { signal: caller.signal } : {}) }));
  if (leaves) { await tick(); caller.abort(); }
  return closing;
}

export async function gatedCursor(t: TestContext, route: CursorRoute, held: readonly Gate[], limits?: CursorProviderOptions['limits']) {
  const reports: string[] = [];
  const calls: string[] = [];
  const waiters = new Map<string, PromiseWithResolvers<void>>();
  const unsettled = new Map<Call, Promise<unknown>>();
  const holding = new Set<Gate>(held);
  let movements = 0;
  const entered = Promise.withResolvers<void>();
  const end = Promise.withResolvers<void>();
  const gates = Object.fromEntries(gateNames.map((gate) => {
    const released = Promise.withResolvers<void>();
    return [gate, { promise: released.promise, resolve() { if (holding.delete(gate)) movements++; released.resolve(); } }];
  })) as Record<Gate, { readonly promise: Promise<void>; resolve(): void }>;
  for (const gate of gateNames) if (!held.includes(gate)) gates[gate].resolve();
  const record = (entry: string) => { calls.push(entry); waiters.get(entry)?.resolve(); };
  function track<T>(work: (hold: (gate: Gate) => Promise<void>) => Promise<T>): Promise<T> {
    const call: Call = {};
    const pending = (async () => work(async (gate) => { call.at = gate; await gates[gate].promise; delete call.at; }))();
    const leave = () => { unsettled.delete(call); movements++; };
    unsettled.set(call, pending);
    movements++;
    void pending.then(leave, leave);
    return pending;
  }

  const app = await local(t, async send => { await send({ type: 'text-delta', text: 'before' }); entered.resolve(); await end.promise; });
  const sdk = await app.sdk();
  const archive = sdk.Agent.archive!;
  const options: CursorProviderOptions = { settingSources: [], ...(limits ? { limits } : {}),
    onDiagnostic({ reasonCode, fieldPath }) {
      if (reasonCode.startsWith('cursor_unawaited_call_')) reports.push(`${reasonCode.slice('cursor_unawaited_call_'.length)} ${fieldPath}`);
    },
    sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent,
      archive: (id) => track(async (hold) => { record('archive sent'); await hold('archive'); await archive(id); record('archive answered'); }),
      create: (createOptions) => track(async () => {
        const agent = await sdk.Agent.create(createOptions);
        const close = agent[Symbol.asyncDispose].bind(agent);
        const send = agent.send.bind(agent);
        return Object.assign(agent, {
          [Symbol.asyncDispose]: () => track(async (hold) => {
            record('agent close sent'); await hold('close'); await close(); record('agent close answered');
          }),
          send: (...args: Parameters<typeof send>) => track(async (hold) => {
            record('prompt taken');
            const run = await send(...args);
            await hold('prompt');
            record('prompt answered');
            const cancel = run.cancel.bind(run);
            const wait = run.wait.bind(run);
            const stream = run.stream.bind(run);
            return Object.assign(run, {
              cancel: () => track(async (hold) => {
                record('run.cancel sent'); await hold('cancel'); await cancel(); end.resolve(); record('run.cancel answered');
              }),
              wait: () => track(() => wait()),
              stream() {
                const items = stream();
                const next = items.next.bind(items);
                const finish = items.return.bind(items);
                return Object.assign(items, {
                  next: (...read: Parameters<typeof next>) => track(() => next(...read)),
                  return: (...read: Parameters<typeof finish>) => track(() => finish(...read)),
                });
              },
            });
          }),
        });
      }) },
      Cursor: { ...sdk.Cursor, models: { ...sdk.Cursor.models,
        list: (...read: Parameters<typeof sdk.Cursor.models.list>) => track(() => sdk.Cursor.models.list(...read)) } } }) };
  const opened = route === 'registry'
    ? await open(options).then(({ instance, registry }) => ({ instance, dispose: () => registry.dispose() }))
    : await Promise.resolve(createCursorProviderDriver({ credentials: { apiKey: fakeKey }, ...options }).materialize(definition))
      .then(instance => ({ instance, dispose: () => instance.dispose() }));
  return {
    ...opened, app, reports, entered, end, gates,
    release() { for (const gate of gateNames) gates[gate].resolve(); end.resolve(); },
    /** Resolves once the call log records this entry. */
    reached(entry: string) {
      if (calls.includes(entry)) return Promise.resolve();
      const waiter = waiters.get(entry) ?? Promise.withResolvers<void>();
      waiters.set(entry, waiter);
      return waiter.promise;
    },
    /**
     * Resolves once every tracked call has settled or waits at a gate still held, and then a whole event-loop turn
     * passes with no call starting, settling or released. The provider has nothing else to await from Cursor, so
     * every report it owes has been made and no other can follow until the test acts again.
     */
    async settled() {
      for (;;) {
        const moving = [...unsettled].filter(([call]) => !call.at || !holding.has(call.at)).map(([, work]) => work);
        if (moving.length) {
          await Promise.allSettled(moving);
          continue;
        }
        const before = movements;
        await tick();
        if (movements === before) return;
      }
    },
    count: (member: string) => reports.filter(report => report.endsWith(` ${member}`)).length,
    /** Reports carried on close's own writes: the run's cancel and the agent close. */
    closeOwn: () => reports.filter(report => report.endsWith(' run.cancel') || report.endsWith(' agent.[Symbol.asyncDispose]')).length,
    distinct: () => new Set(reports).size === reports.length,
  };
}
