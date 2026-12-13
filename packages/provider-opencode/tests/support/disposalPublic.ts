// ------------------------------------------------------------------------------------------------
//                disposalPublic.ts - A real instance's close() and dispose(), driven step by step under fake time against item 7's model (reviews 32 A, 42 A, 6 A)
// ------------------------------------------------------------------------------------------------

import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { mock } from 'node:test';

import { createOpenCodeHarness } from './harness.js';
import { RECORDED, SESSION_PATH, selection } from './lifecycleScene.js';
import { alive } from './processes.js';

/** How OpenCode settles close's put-back: as it does, by refusing it, never while it runs, or after an exchange reset (no answer). */
export type PutBackFate = 'answered' | 'refused' | 'never' | 'reset';
/**
 * The application's and time's steps: close; close asked again from its own signal's abort listener with another reason
 * and a signal already aborted, and disposal from there too; disposal; disposal reentered, close too, from inside the
 * first abort disposal itself makes, synchronously (review 33 A's probe); close's or disposal's deadline, reached
 * exactly; OpenCode answering (or applying) the put-back.
 */
export type PublicStep = 'close' | 'reenter' | 'dispose' | 'reenter-dispose' | 'close-deadline' | 'dispose-deadline' | 'answer';
export type PublicEvent =
  | Readonly<{ type: 'sent' }>
  | Readonly<{ type: 'answered'; fate: PutBackFate }>
  | Readonly<{ type: 'asked'; call: string; at: number }>
  | Readonly<{ type: 'report'; code: string; at: number }>
  | Readonly<{ type: 'returned'; call: string; outcome: string; at: number; started: number; alive: readonly number[] }>
  | Readonly<{ type: 'step'; step: PublicStep; at: number }>
  /** Disposal's first abort, and each time that controller is aborted again while the step runs. */
  | Readonly<{ type: 'aborted'; at: number }>
  | Readonly<{ type: 'quiet'; at: number; pending: readonly string[] }>
  | Readonly<{ type: 'end'; again: string; reopened: string; alive: readonly number[] }>;

/** The model's own deadlines, given to the instance as its limits. */
export const PUBLIC_DEADLINES = Object.freeze({ close: 300, dispose: 700 });

/**
 * OpenCode's HTTP over `node:http`, whose sockets fake time does not reach: Node 22's `fetch` waits on the global
 * `setTimeout` inside an exchange, which fake time would hold until a deadline.
 */
const nativeFetch = (url: string, init?: RequestInit): Promise<Response> => new Promise((resolve, reject) => {
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  const body = typeof init?.body === 'string' ? init.body : undefined;
  const sent = httpRequest(url, { method: init?.method ?? 'GET', headers: { ...headers, ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }) },
    ...(init?.signal ? { signal: init.signal } : {}) }, (answer) => {
    const status = answer.statusCode ?? 500;
    const empty = [101, 204, 205, 304].includes(status);
    if (empty) answer.resume();
    resolve(new Response(empty ? null : Readable.toWeb(answer) as ReadableStream, { status,
      headers: Object.entries(answer.headers).flatMap(([name, value]) => (value === undefined ? [] : [[name, String(value)] as [string, string]])) }));
  });
  sent.once('error', reject);
  sent.end(body);
});
/** Real time, for OpenCode's processes and sockets, which fake time does not move. */
const realTimeout = globalThis.setTimeout;
const realDelay = (ms: number) => new Promise<void>((resolve) => { realTimeout(resolve, ms); });
const putBack = (url: unknown, init: RequestInit | undefined) => new URL(String(url)).pathname === `${SESSION_PATH}/agent` && init?.method === 'POST'
  && (JSON.parse(String(init.body)) as { agent?: string }).agent === 'build';

/**
 * Runs `steps` against a spawned instance, OpenCode settling the put-back as `fate` says. Each event is handed to `see`
 * as it happens, a call asked from a listener included, before anything after it runs.
 */
export async function drivePublic(fate: PutBackFate, steps: readonly PublicStep[], see: (event: PublicEvent) => void): Promise<void> {
  const events = { push: see };
  const answer = Promise.withResolvers<void>();
  // Fake time is the timers' alone: `Date` stays real, since Node 22's undici reads it to expire its connections.
  let elapsed = 0;
  const now = () => elapsed;
  const tick = (ms: number) => { mock.timers.tick(ms); elapsed += ms; };
  const harness = await createOpenCodeHarness(RECORDED as never, { native: true, options: {
    limits: { serverStartTimeoutMs: 2_000, requestTimeoutMs: 2_000, terminationGraceMs: 100, closeTimeoutMs: PUBLIC_DEADLINES.close,
      disposeTimeoutMs: PUBLIC_DEADLINES.dispose },
    onDiagnostic({ reasonCode }: { reasonCode: string }) { if (/restored|unconfirmed/u.test(reasonCode)) events.push({ type: 'report', code: reasonCode, at: now() }); },
    async fetch(url: unknown, init: RequestInit | undefined) {
      if (!putBack(url, init)) return nativeFetch(url as string, init);
      events.push({ type: 'sent' });
      if (fate === 'reset') {
        void answer.promise.then(() => nativeFetch(url as string, init)).then((response) => response.arrayBuffer()).catch(() => undefined);
        throw new TypeError('HTTP socket reset before response');
      }
      await answer.promise;
      const response = fate === 'refused' ? new Response(JSON.stringify({ _tag: 'InvalidRequestError' }), { status: 400 })
        : await nativeFetch(url as string, init);
      events.push({ type: 'answered', fate });
      return response;
    },
  } } as never);
  const pending = new Map<string, Promise<void>>();
  /** Every deadline a call starts: time stops at each, so what it ends is seen at it. */
  const deadlines: number[] = [];
  const pids = () => harness.requests().filter(({ kind }) => kind === 'launch').map(({ pid }) => pid as number).filter(alive);
  const call = (name: string, work: () => unknown) => {
    const started = now();
    events.push({ type: 'asked', call: name, at: started });
    deadlines.push(started + PUBLIC_DEADLINES.close, ...(name.startsWith('dispose') ? [started + PUBLIC_DEADLINES.dispose] : []));
    // Called at once, as the application's listener calls it: nothing is deferred to a later microtask.
    const done = new Promise((resolve) => { resolve(work()); }).then(() => 'resolved', (error: { name?: string; reasonCode?: string; message?: string }) =>
      error.name === 'AbortError' ? 'AbortError' : error.reasonCode ?? error.message ?? 'failed')
      .then((outcome) => { pending.delete(name); events.push({ type: 'returned', call: name, outcome, at: now(), started, alive: pids() }); });
    pending.set(name, done);
  };
  const quiet = async () => {
    for (let turn = 0; turn < 3; turn += 1) await realDelay(25);
    events.push({ type: 'quiet', at: now(), pending: [...pending.keys()] });
  };
  try {
    const session = await harness.resumeSession();
    if ((await selection(session, 'agent', 'triage')).status !== 'completed') throw new Error('the selection was not applied');
    mock.timers.enable({ apis: ['setTimeout'] });
    const starts: Record<'close' | 'dispose', number | undefined> = { close: undefined, dispose: undefined };
    for (const step of steps) {
      events.push({ type: 'step', step, at: now() });
      if (step === 'close') {
        starts.close ??= now();
        call('close', () => session.close({ reason: 'idle' }));
      } else if (step === 'reenter') {
        const own = new AbortController();
        // From the application's own abort listener, synchronously: close again with other inputs, and disposal.
        own.signal.addEventListener('abort', () => {
          call('close again', () => session.close({ reason: 'shutdown', signal: AbortSignal.abort() }));
          starts.dispose ??= now();
          call('dispose from a listener', () => harness.instance.dispose());
        }, { once: true });
        starts.close ??= now();
        call('close with a signal', () => session.close({ reason: 'idle', signal: own.signal }));
        own.abort();
      } else if (step === 'dispose') {
        starts.dispose ??= now();
        call(`dispose ${pending.size}`, () => harness.instance.dispose());
      } else if (step === 'reenter-dispose') {
        starts.dispose ??= now();
        await reenteringDisposal(() => {
          call('dispose from its abort', () => harness.instance.dispose());
          call('close from its abort', () => session.close({ reason: 'shutdown', signal: AbortSignal.abort() }));
        }, () => { events.push({ type: 'aborted', at: now() }); }, async () => {
          call(`dispose ${pending.size}`, () => harness.instance.dispose());
          await quiet();
        });
      } else if (step === 'answer') {
        answer.resolve();
        // In an answer-first schedule, let the real peer finish its socket and process work before advancing fake time.
        if (!steps.includes('close-deadline') && !steps.includes('dispose-deadline')) {
          await Promise.race([Promise.allSettled(pending.values()), realDelay(1_000)]);
        }
      } else {
        const start = starts[step === 'close-deadline' ? 'close' : 'dispose'];
        const target = start === undefined ? now() : start + PUBLIC_DEADLINES[step === 'close-deadline' ? 'close' : 'dispose'];
        if (target - 1 > now()) {
          tick(target - 1 - now());
          await quiet();
        }
        if (target > now()) tick(target - now());
      }
      await quiet();
    }
    // OpenCode settles what it holds, and time runs on: every call ends, and close's work with them.
    answer.resolve();
    const runOn = async (done: () => boolean) => {
      for (let round = 0; round < 8 && !done(); round += 1) {
        const next = Math.min(...deadlines.filter((deadline) => deadline > now()));
        tick(Number.isFinite(next) ? next - now() : PUBLIC_DEADLINES.dispose);
        await quiet();
      }
    };
    await runOn(() => false);
    // Disposal again, with nothing left open: real time for OpenCode's processes first, and its own time only in steps.
    let again: string | undefined;
    const disposing = Promise.resolve(harness.instance.dispose()).then(() => 'resolved', (error: { message?: string }) => error.message ?? 'failed')
      .then((outcome) => { again = outcome; });
    for (let step = 0; step < PUBLIC_DEADLINES.dispose / 50 && again === undefined; step += 1) {
      await quiet();
      if (again === undefined) tick(50);
    }
    await disposing;
    const reopened = await Promise.resolve(harness.resumeSession()).then(() => 'opened', (error: { message?: string }) => error.message ?? 'refused');
    events.push({ type: 'end', again: again ?? 'pending', reopened, alive: pids() });
  } finally {
    mock.timers.reset();
    answer.resolve();
    await harness.dispose().catch(() => undefined);
  }
}

/**
 * Runs `work` (a disposal) with the first controller it aborts reentered from that abort's own listener: `reenter`
 * synchronously, and `aborted` told of each abort of that controller, until `work` ends.
 */
async function reenteringDisposal(reenter: () => void, aborted: () => void, work: () => Promise<void>): Promise<void> {
  const abort = AbortController.prototype.abort;
  let first: AbortController | undefined;
  AbortController.prototype.abort = function (this: AbortController, reason?: unknown) {
    if (!first) {
      first = this;
      this.signal.addEventListener('abort', reenter, { once: true });
    }
    if (first === this) aborted();
    abort.call(this, reason);
  };
  try {
    await work();
  } finally {
    AbortController.prototype.abort = abort;
  }
}
