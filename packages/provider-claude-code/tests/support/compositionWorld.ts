// ------------------------------------------------------------------------------------------------
//                compositionWorld.ts - The provider's public close and dispose against a generated harness, in fake time (checklist 7)
// ------------------------------------------------------------------------------------------------
// The real driver runs a session with a fake SDK (the scripted double, spawning through the provider's own process owner) and a fake
// operating system (`processHost`). A plan turn may be running when cleanup begins (its prompt with Claude), or still entering (Claude
// holding its plan write, or answering it with no report, so the provider still waits for Claude to show plan); Claude answers the interrupt and the mode writes as
// the plan says (answered and reported, answered unreported, refused, held for good, lost when Claude Code exits as the SDK rejects
// what is pending then, a transport error); Claude Code exits when its input
// closes or only when stopped; its group stop follows a script; an SDK spawn may arrive while close runs or after it completed; the
// conversation may be resumed while its Claude Code may still run; an instance read may be in
// flight, its Claude Code started and never answering, its stop following the same script; a diagnostic listener may call cleanup
// again with other inputs. Every call, write, stop, exit and diagnostic is recorded in fake time, one millisecond at a
// time, so the model (lifecycleEnumerator.test.ts) checks each step against its own deadlines.

import { PassThrough } from 'node:stream';

import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { createScriptedClaudeSdk, loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { sessionConfiguration, writeProbeClaude } from './harness.js';
import { TEST_CREDENTIALS } from './testRoute.js';

export type StopScript = 'ok' | 'fail1' | 'survive' | 'reject' | 'hang';
export type WriteAnswer = 'answer' | 'silent' | 'refuse' | 'hold' | 'lost' | 'transport';
export interface CompositionPlan {
  readonly plan: boolean; readonly restore: WriteAnswer; readonly interrupt: 'answer' | 'hold' | 'lost'; readonly stop: StopScript;
  readonly turn: 'running' | 'entering' | 'unconfirmed'; readonly quits: boolean; readonly late: 'none' | 'during' | 'after'; readonly resume: boolean;
  readonly read: 'none' | 'held';
  readonly order: 'close' | 'dispose' | 'close-then-dispose' | 'close-twice';
  readonly reenter: 'none' | 'close' | 'dispose';
}
export interface Call { readonly kind: 'close' | 'dispose'; readonly at: number; readonly bound: number; returned?: number; outcome?: string; readonly reentrant: boolean }
export interface Proc { readonly id: number; readonly role: 'session' | 'late' | 'read' | 'resume'; readonly startedAt: number; inputClosedAt?: number; exitAt?: number; goneAt?: number; readonly stops: { at: number; end?: number; ok?: boolean }[] }
export interface CompositionRecord {
  readonly calls: Call[]; readonly procs: Proc[]; readonly writes: { mode: string; at: number }[]; interrupts: number;
  readonly diagnostics: { code: string; at: number }[]; refusal?: string; readonly violations: string[];
}

/** The model's own deadlines, which the provider is configured with. */
export const CLOSE_DEADLINE_MS = 300;
export const DISPOSE_DEADLINE_MS = 6_000;
const QUIT_MS = 20;
const STOP_MS = 50;

const fixture = (() => {
  const base = loadClaudeCodeFixture('config');
  const events = base.events.slice(0, 4).map((event) => (event.kind === 'client_result' && event.action === 'initializationResult'
    ? { ...event, result: { ...(event.result as object), current_permission_mode: 'default' } } : event));
  // Claude takes the turn's prompt, ends the turn when it takes the interrupt, and then writes nothing more: its stream stays open until
  // the provider closes the query.
  const result = base.events.find((event) => event.kind === 'message' && (event.message as { type?: string }).type === 'result')!;
  const prompt = (result.message as { user_message_uuid?: string }).user_message_uuid;
  return { ...base, scenario: 'composition', events: [...events, { t: 0, kind: 'client', action: 'push_user', message: { uuid: prompt } },
    { t: 0, kind: 'client', action: 'interrupt' }, result, { t: 0, kind: 'client', action: 'close' }] };
})();

const flush = async () => { for (let pass = 0; pass < 3; pass += 1) await new Promise((resolve) => setImmediate(resolve)); };

type Timers = { tick: (ms: number) => void; enable: (input: { apis: ('setTimeout' | 'Date')[]; now: number }) => void };

/** Runs `plan` through the public close and dispose; `check` sees the record after every millisecond. */
export async function runComposition(plan: CompositionPlan, directory: string, timers: Timers, mockNow: () => void,
  check: (record: CompositionRecord, now: number) => void): Promise<CompositionRecord> {
  const record: CompositionRecord = { calls: [], procs: [], writes: [], interrupts: 0, diagnostics: [], violations: [] };
  let fake = false;
  const now = () => (fake ? Date.now() : -1);
  const children = new Map<number, { proc: Proc; exit: () => void; gone: () => void }>();
  let spawned = 0;
  const pendingAtExit: (() => void)[] = [];
  const lost = () => new Promise<never>((_resolve, reject) => { pendingAtExit.push(() => reject(new Error('Claude Code exited'))); });
  let role: Proc['role'] = 'session';
  const processHost = {
    start: () => {
      spawned += 1;
      const proc: Proc = { id: spawned, role, startedAt: now(), stops: [] };
      record.procs.push(proc);
      let exit!: () => void;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        exit = () => {
          if (proc.exitAt !== undefined) return;
          proc.exitAt = now();
          resolve({ code: 0, signal: null });
          if (proc.role === 'session') for (const reject of pendingAtExit.splice(0)) reject();
        };
      });
      const gone = () => { proc.goneAt ??= now(); exit(); };
      const stdin = new PassThrough();
      stdin.on('finish', () => {
        proc.inputClosedAt ??= now();
        if (plan.quits) setTimeout(() => (plan.stop === 'ok' ? gone() : exit()), QUIT_MS);
      });
      children.set(proc.id, { proc, exit, gone });
      return { pid: 4_000_000 + proc.id, stdin, stdout: new PassThrough(), exited, assertAlive: () => undefined, stderrBytes: () => 0,
        terminate: async () => undefined };
    },
    stop: async (harness: { pid: number }) => {
      const child = children.get(harness.pid - 4_000_000)!;
      const attempt: Proc['stops'][number] = { at: now() };
      child.proc.stops.push(attempt);
      const script = child.proc.role === 'late' ? 'fail1' : plan.stop;
      if (script === 'hang') return new Promise<boolean>(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, STOP_MS));
      if (script === 'ok' || (script === 'fail1' && child.proc.stops.length >= 2)) child.gone();
      attempt.end = now();
      attempt.ok = child.proc.goneAt !== undefined;
      if (script === 'reject') throw new Error('the process table could not be read');
      return attempt.ok;
    },
  };
  const scripted = createScriptedClaudeSdk([fixture as never]);
  let spawnLate: (() => void) | undefined;
  let startups = 0;
  let prompted = false;
  const answer = (mode: string, underlying: () => Promise<unknown>): Promise<unknown> => {
    record.writes.push({ mode, at: now() });
    const behaviour = mode === 'plan' ? (plan.turn === 'entering' ? 'hold' : plan.turn === 'unconfirmed' ? 'silent' : 'answer') : plan.restore;
    if (behaviour === 'answer') return underlying();
    if (behaviour === 'silent') return Promise.resolve();
    if (behaviour === 'refuse') return Promise.reject(Object.assign(new Error('Claude refused the mode'), { errorClass: 'control_request_failed' }));
    if (behaviour === 'transport') return Promise.reject(new Error('write EPIPE'));
    if (behaviour === 'lost') return lost();
    return new Promise(() => undefined);
  };
  const sdk = {
    ...scripted,
    startup: async (params: { options: Record<string, unknown> }) => {
      const spawn = params.options.spawnClaudeCodeProcess as (options: unknown) => { stdin: PassThrough };
      // A resume, or an instance read: Claude Code starts and never answers its initialization.
      if (params.options.resume !== undefined || (startups += 1) > 1) {
        role = params.options.resume !== undefined ? 'resume' : 'read';
        spawn({ command: 'claude', args: [], env: {}, signal: new AbortController().signal });
        return new Promise<never>(() => undefined);
      }
      const child = spawn({ command: 'claude', args: [], env: {}, signal: new AbortController().signal });
      spawnLate = () => { role = 'late'; spawn({ command: 'claude', args: [], env: {}, signal: new AbortController().signal }); };
      const warm = await scripted.startup(params as never) as unknown as { query: (prompt: AsyncIterable<unknown>) => Record<string, unknown> };
      return {
        ...warm,
        query: (prompt: AsyncIterable<unknown>) => {
          // As the SDK does, the provider's input is read as it comes, and Claude Code's input ends when it ends.
          const queued: unknown[] = [];
          let wake: (() => void) | undefined;
          let ended = false;
          void (async () => {
            for await (const message of prompt) { queued.push(message); prompted = true; wake?.(); }
            ended = true;
            child.stdin.end();
            wake?.();
          })();
          const input = (async function* () {
            for (;;) {
              while (queued.length > 0) yield queued.shift();
              if (ended) return;
              await new Promise<void>((resolve) => { wake = resolve; });
            }
          })();
          const query = warm.query(input);
          return new Proxy(query, { get(target, key, receiver) {
            if (key === 'setPermissionMode') return (mode: string) => answer(mode, () => (target.setPermissionMode as (mode: string) => Promise<unknown>).call(target, mode));
            if (key === 'interrupt') return () => {
              record.interrupts += 1;
              if (plan.interrupt === 'lost') return lost();
              return plan.interrupt === 'answer' ? (target.interrupt as () => Promise<unknown>).call(target) : new Promise(() => undefined);
            };
            if (key === 'close') return () => { child.stdin.end(); return (target.close as () => void).call(target); };
            const value = Reflect.get(target, key, receiver) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          } });
        },
      };
    },
  };
  let reentered = false;
  let binding: unknown;
  const call = (kind: Call['kind'], reentrant: boolean, work: () => Promise<unknown>) => {
    const entry: Call = { kind, at: now(), bound: kind === 'close' ? CLOSE_DEADLINE_MS : DISPOSE_DEADLINE_MS, reentrant };
    record.calls.push(entry);
    void work().then((outcome) => { entry.returned = now(); entry.outcome = (outcome as { cleanup?: string } | undefined)?.cleanup ?? 'none'; },
      () => { entry.returned = now(); entry.outcome = 'rejected'; });
  };
  const executable = await writeProbeClaude(directory);
  const driver = createClaudeCodeProviderDriver({
    sdk: async () => sdk as never, processHost: processHost as never, pathToClaudeCodeExecutable: executable, credentials: TEST_CREDENTIALS,
    env: { PATH: '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: `${directory}/.claude` },
    limits: { interruptGraceMs: CLOSE_DEADLINE_MS, disposeTimeoutMs: DISPOSE_DEADLINE_MS },
    onDiagnostic: (diagnostic) => {
      record.diagnostics.push({ code: (diagnostic as { reasonCode: string }).reasonCode, at: now() });
      // A listener that cleans up again, with other inputs, while cleanup runs.
      if (!fake || reentered || plan.reenter === 'none') return;
      reentered = true;
      if (plan.reenter === 'close') call('close', true, () => Promise.resolve(session.close({ reason: 'error', signal: AbortSignal.abort() } as never)));
      else call('dispose', true, () => Promise.resolve(instance.dispose()));
    },
  });
  const instance = await driver.materialize({ providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-composition'), driverConfiguration: {} } as never);
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-composition-session'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: (created: unknown) => { binding = created; } } as never);
  if (plan.plan) {
    void (async () => { try { for await (const output of session.startTurn({ turnId: parseAgentTurnId('turn-plan'), interactionMode: 'plan',
      parts: [{ type: 'text', text: 'Plan.' }] } as never).outputs) void output; } catch { /* Ended by cleanup. */ } })();
    const until = async (ready: () => boolean) => {
      for (let waited = 0; waited < 400 && !ready(); waited += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await until(() => record.writes.some((write) => write.mode === 'plan'));
    if (plan.turn === 'running') await until(() => prompted);
    await flush();
  }
  if (plan.read === 'held') {
    const environment = instance.environment;
    if (environment?.kind === 'read') {
      void environment.readEnvironment({ signal: new AbortController().signal, environmentId: 'claude-composition-environment',
        workingDirectory: directory, configuration: sessionConfiguration } as never).catch(() => undefined);
    }
    for (let waited = 0; waited < 200 && !record.procs.some((proc) => proc.role === 'read'); waited += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  mockNow();
  fake = true;
  if (plan.order !== 'dispose') call('close', false, () => Promise.resolve(session.close({ reason: 'shutdown' })));
  else call('dispose', false, () => Promise.resolve(instance.dispose()));
  for (let at = 0; at <= 12_000; at += 1) {
    if ((at === 10 && plan.late === 'during') || (at === 100 && plan.late === 'after')) spawnLate?.();
    if (at === CLOSE_DEADLINE_MS + 10 && plan.resume && instance.adapter.resumption.kind === 'supported') {
      void Promise.resolve(instance.adapter.resumption.resumeSession({ sessionId: parseAgentSessionId('claude-composition-resumed'),
        workingDirectory: directory, configuration: sessionConfiguration, binding } as never)).catch(() => undefined);
    }
    if (at === 50 && plan.order === 'close-then-dispose') call('dispose', false, () => Promise.resolve(instance.dispose()));
    if (at === CLOSE_DEADLINE_MS + 10 && plan.order === 'close-twice') call('close', false, () => Promise.resolve(session.close({ reason: 'shutdown' })));
    timers.tick(1);
    await flush();
    check(record, Date.now());
    const returned = record.calls.every((entry) => entry.returned !== undefined);
    // Until each process is gone, every stop the provider began on it ended and its end long enough ago to be observed (the hand-back's
    // output read to the end, then its exit), or its script says it never will be once the provider tried: a survivor's stop ended, a
    // hanging one began.
    const script = (proc: Proc) => (proc.role === 'late' ? 'fail1' : plan.stop);
    const settled = (proc: Proc) => proc.goneAt !== undefined && Date.now() - proc.goneAt >= 10 && proc.stops.every((stop) => stop.end !== undefined);
    const quiet = record.procs.every((proc) => settled(proc) || proc.role === 'resume'
      || (['survive', 'reject'].includes(script(proc)) && proc.stops.some((stop) => stop.end !== undefined))
      || (script(proc) === 'hang' && proc.stops.length > 0));
    if (returned && quiet && at > CLOSE_DEADLINE_MS + 60) break;
  }
  // The stop reason a later call reports.
  try { await session.startTurn({ turnId: parseAgentTurnId('turn-after'), interactionMode: 'default', parts: [{ type: 'text', text: 'Again.' }] } as never).outputs[Symbol.asyncIterator]().next(); }
  catch (error) { record.refusal = (error as { reasonCode?: string; code?: string }).reasonCode ?? (error as { code?: string }).code; }
  return record;
}
