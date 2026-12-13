// ------------------------------------------------------------------------------------------------
//                ledgerAlphabet.ts - The call ledger's alphabet: every caller behaviour over every transport behaviour, at the cap's bounds, and each call's exact outcome - Dependencies: client, transport
// ------------------------------------------------------------------------------------------------

import { setImmediate as tick } from 'node:timers/promises';

import { CodexAppServerClient } from '../../src/node/client.js';
import { createScriptedCodexAppServerTransport, type CodexAppServerTransport } from '../../src/node/transport.js';

/** The caller of each call: it waits, aborts once its frame left, or takes a control's provisional return (`deferred`). */
export const CALLERS = ['waits', 'aborts', 'deferred'] as const;
/**
 * What Codex's transport does with the calls: answers each, refuses each, answers each though every write reported an
 * error after the frame was delivered, answers nothing until a burst of every reply as it exits, or loses its output
 * stream while the process runs on, until it exits.
 */
export const TRANSPORTS = ['answer', 'refusal', 'write_error_after_delivery', 'reply_burst_at_exit', 'stream_loss'] as const;
/** How many calls: one, two, the waiting cap, and one past it. */
export const COUNTS = [1, 2, 64, 65] as const;
/** The waiting cap, from item 7's bound on calls a caller still waits for (the client's documented 64). */
export const CAP = 64;

export type Caller = (typeof CALLERS)[number];
export type Transport = (typeof TRANSPORTS)[number];
export interface LedgerScenario { readonly caller: Caller; readonly transport: Transport; readonly count: (typeof COUNTS)[number] }

export const ledgerScenarios = (): LedgerScenario[] =>
  CALLERS.flatMap((caller) => TRANSPORTS.flatMap((transport) => COUNTS.map((count) => ({ caller, transport, count }))));

/** What one call's caller sees, and the late outcome its call reports once, if its caller stopped waiting. */
export interface CallExpected { readonly caller: 'resolved' | 'refused' | 'aborted' | 'provisional' | 'capacity' | 'ended'; readonly report: string | null }

const settlement = (transport: Transport) => transport === 'refusal' ? 'codex_call_refused_after_wait'
  : transport === 'stream_loss' ? 'codex_call_unanswered_at_exit' : 'codex_call_answered_after_wait';

/**
 * Item 7's ledger, per call. A write error is evidence of nothing, so its call stays until Codex answers; a control
 * returns provisionally only once its write succeeded. A caller who aborts or takes a provisional return stops waiting:
 * its call holds no capacity and reports its outcome once when Codex's answer or the observed exit settles it. Only
 * calls whose callers still wait count against the cap; one past it is refused before anything is written.
 */
export function ledgerExpected(scenario: LedgerScenario): CallExpected[] {
  let waiting = 0;
  return Array.from({ length: scenario.count }, () => {
    const waits = scenario.caller === 'waits' || (scenario.caller === 'deferred' && scenario.transport === 'write_error_after_delivery');
    if (waits && waiting >= CAP) return { caller: 'capacity', report: null };
    if (waits) {
      waiting += 1;
      return { caller: scenario.transport === 'refusal' ? 'refused' : scenario.transport === 'stream_loss' ? 'ended' : 'resolved', report: null };
    }
    return { caller: scenario.caller === 'aborts' ? 'aborted' : 'provisional', report: settlement(scenario.transport) };
  });
}

/** One scenario through the client and a scripted Codex: each call's caller outcome and the reports, in order. */
export async function runLedgerScenario(scenario: LedgerScenario): Promise<{ callers: string[]; reports: string[] }> {
  const base = createScriptedCodexAppServerTransport();
  const exit = Promise.withResolvers<void>();
  const lost = Promise.withResolvers<never>();
  lost.promise.catch(() => undefined);
  let failure: Error | null = null;
  const reports: string[] = [];
  const sent: string[] = [];
  const answer = (id: string) => scenario.transport === 'refusal' ? { id, error: { code: -32603, message: 'fixture refusal' } } : { id, result: {} };
  const transport: CodexAppServerTransport = {
    ...base,
    failure: () => failure,
    exited: () => exit.promise,
    outputBackpressured: () => scenario.caller === 'deferred',
    callSettledAfterWait: (method, outcome) => { reports.push(outcome); },
    receive: (signal) => Promise.race([base.receive(signal), lost.promise]),
    async send(message) {
      await base.send(message);
      if ('id' in message && typeof message.id === 'string') sent.push(message.id);
      if (scenario.transport === 'write_error_after_delivery') throw Object.assign(new Error('write reset after delivery'), { code: 'ECONNRESET' });
    },
    async close() {
      // A burst of every reply, accepted as Codex exits.
      if (scenario.transport === 'reply_burst_at_exit') for (const id of sent) base.push(answer(id));
      exit.resolve();
      await base.close();
    },
  };
  const client = new CodexAppServerClient({ transport, idPrefix: 'ledger' });
  const callers: string[] = Array.from({ length: scenario.count }, () => 'pending');
  const settled: Promise<void>[] = [];
  for (let index = 0; index < scenario.count; index += 1) {
    const controller = new AbortController();
    const call = client.interruptTurn({ threadId: 'thread', turnId: 'turn', signal: controller.signal,
      ...(scenario.caller === 'deferred' ? { onReceiptDeferred() {} } : {}) });
    settled.push(call.then(() => { callers[index] = callers[index] === 'pending' ? 'resolved' : callers[index]!; }, (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      callers[index] = /capacity is exhausted/u.test(message) ? 'capacity' : /aborted/u.test(message) ? 'aborted'
        : /fixture refusal/u.test(message) ? 'refused' : 'ended';
    }));
    await tick();
    if (scenario.caller === 'aborts') controller.abort();
  }
  await tick();
  // A provisional return resolves the caller's promise at once; mark it before Codex answers anything.
  if (scenario.caller === 'deferred') for (const [index, state] of callers.entries()) if (state === 'resolved') callers[index] = 'provisional';
  if (scenario.transport === 'answer' || scenario.transport === 'refusal' || scenario.transport === 'write_error_after_delivery') {
    for (const id of sent) base.push(answer(id));
  }
  if (scenario.transport === 'stream_loss') {
    failure = new Error('Codex app-server stdout failed.');
    lost.reject(failure);
  }
  await tick();
  await tick();
  await client.close();
  await Promise.all(settled);
  await tick();
  return { callers, reports };
}
