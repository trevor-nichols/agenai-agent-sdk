// ------------------------------------------------------------------------------------------------
//                cutPoints.ts - Each recording cut after each native event and ended by each exit kind - Node test support
// ------------------------------------------------------------------------------------------------

import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession, AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent, OpenCodeRecording } from '../../src/testing/index.js';
import { answerRequest } from './drives.js';
import { openCodeBasicAuthorization } from '../../src/node/transport/client.js';
import { createOpenCodeHarness, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeTurn } from './harness.js';

export const EXITS = ['crash', 'cancel', 'interrupt', 'close', 'turn end'] as const;
export type Exit = (typeof EXITS)[number];

type Step = Readonly<{ turn: AgentProviderStartTurnInput; interruptAtAsk?: number }> | Readonly<{ select: readonly [string, string] }>
  | Readonly<{ operation: true }>;

/** What the application does in each recording, as its own tests drive it. */
const PLANS: Readonly<Record<OpenCodeRecording, Readonly<{ selections?: readonly Readonly<{ key: string; optionId: string }>[]; steps: readonly Step[] }>>> = {
  'native-turn': { steps: [{ turn: openCodeTurn('Work') }] },
  'todos-mcp-question-subagent': { steps: [{ turn: openCodeTurn('Work') }] },
  'plan-agent': { steps: [{ turn: openCodeTurn('Work', '1', 'plan') }] },
  'image-and-skill': { steps: [{ turn: openCodeTurn('Work', '1') }, { turn: openCodeTurn('Work', '2') }] },
  'model-variant': { selections: [{ key: 'model', optionId: 'openai/gpt-6.2-sol' }, { key: 'variant', optionId: 'low' }],
    steps: [{ turn: openCodeTurn('Say hi', '1') }, { select: ['variant', 'opencode-default'] }, { turn: openCodeTurn('Reply with OK', '2') }] },
  'execution-failures': { selections: [{ key: 'agent', optionId: 'no-such-agent' }],
    steps: [{ turn: openCodeTurn('Say hi', '1') }, { select: ['agent', 'build'] }, { turn: openCodeTurn('Say hi', '2') }] },
  // The recording was interrupted at OpenCode's third permission ask.
  'nested-subagents-interrupt': { steps: [{ turn: openCodeTurn('Delegate'), interruptAtAsk: 3 }] },
  compaction: { steps: [{ operation: true }] },
};

/** A notice after the cut that the provider publishes in order, so an application exit lands right after the cut. */
const PROBE: OpenCodeRecordedEvent = { event: { type: 'tui.toast.show', data: { variant: 'warning', title: 'Cut', message: 'cut point' } } };
export const ENDS = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']);
const STARTS = /^(prompt|compact)$/u;
const root = (entry: OpenCodeRecordedEvent, type: string) => entry.event.type === type && entry.event.data.sessionID === OPENCODE_TEST_SESSION;

/** Each prompt's window in the recording: its gate, OpenCode's delivery of it, and its end (or the recording's end). */
export interface TurnWindow { readonly start: number; readonly inbox?: string; delivered?: number; end?: number }

export function turnWindows(events: readonly OpenCodeRecordedEvent[]): readonly TurnWindow[] {
  const windows: TurnWindow[] = [];
  events.forEach((entry, index) => {
    if (entry.gate !== undefined && STARTS.test(entry.gate)) windows.push({ start: index, inbox: String(entry.event.data.inboxID) });
    const open = windows.at(-1);
    if (!open || open.end !== undefined) return;
    if (open.delivered === undefined && root(entry, 'session.inbox.delivered') && entry.event.data.inboxID === open.inbox) open.delivered = index;
    const cancelled = entry.event.type === 'session.inbox.cancelled' && entry.event.data.inboxID === open.inbox;
    if ([...ENDS].some((type) => root(entry, type)) || cancelled) open.end = index;
  });
  return windows;
}

/** The step a cut falls in: the prompt before it, or the first. */
const windowOf = (windows: readonly TurnWindow[], cut: number) => Math.max(0, windows.filter((window) => window.start <= cut).length - 1);

/** The recording through `cut`, then what the exit sends: OpenCode's own end, or the probe the application's exit follows. */
export function cutScenario(events: readonly OpenCodeRecordedEvent[], cut: number, exit: Exit, operation: boolean): Readonly<{
  events: readonly OpenCodeRecordedEvent[]; exitAfterEvent?: string; probe: boolean;
}> {
  const head = events.slice(0, cut + 1);
  const window = turnWindows(events)[windowOf(turnWindows(events), cut)];
  const enqueued = window !== undefined && window.start <= cut;
  const started = enqueued && head.slice(window.start).some((entry) => root(entry, 'session.execution.started'));
  const event = (type: string, data: Readonly<Record<string, unknown>> = {}) => ({ event: { type, data: { sessionID: OPENCODE_TEST_SESSION, ...data } } });
  const interrupted = [...(started ? [] : [event('session.execution.started')]), event('session.execution.interrupted')];
  // Cut before OpenCode enqueued the prompt, what follows the cut waits for it, as OpenCode's own events would.
  const after = (tail: readonly OpenCodeRecordedEvent[]): readonly OpenCodeRecordedEvent[] => [...head,
    ...(enqueued || tail.length === 0 ? tail : [{ ...tail[0]!, gate: tail[0]!.gate ?? (operation ? 'compact' : 'prompt') }, ...tail.slice(1)])];
  // OpenCode exits right after the cut: after the marker that follows it, which is sent whatever the cut event's gate did.
  if (exit === 'crash') return { events: after([{ event: { ...PROBE.event, id: 'evt_cut_crash' } }]), exitAfterEvent: 'evt_cut_crash', probe: false };
  if (exit === 'turn end') {
    const delivered = window?.delivered !== undefined && window.delivered <= cut;
    // Cut before OpenCode enqueued the prompt, the receipt names the scripted server's own entry.
    const inbox = enqueued ? window.inbox : operation ? 'msg_peer_compact' : 'msg_peer_prompt';
    return { events: after([delivered ? event('session.execution.succeeded') : started ? event('session.execution.failed', { error: { type: 'cut' } })
      : event('session.inbox.cancelled', { inboxID: inbox })]), probe: false };
  }
  if (exit === 'interrupt' && operation) return { events: after(interrupted), probe: false };
  // An interrupt the recording's own drive already sent is the one OpenCode ends the execution for.
  const sent = head.some((entry) => entry.gate === 'interrupt');
  if (exit === 'interrupt') return { events: after([PROBE, ...(sent ? interrupted : [{ gate: 'interrupt', ...interrupted[0]! }, ...interrupted.slice(1)])]), probe: true };
  return { events: after([PROBE]), probe: true };
}

export interface CutRun {
  readonly outputs: readonly AgentProviderOutput[];
  /** This run's workspace and home, which the scripted server names where the recording names its own. */
  readonly workspace: string;
  readonly home: string;
  /** The step the cut fell in, and whether the application exit was applied while it ran. */
  readonly step: number;
  readonly applied: boolean;
  /**
   * OpenCode ended the root's execution in the cut's turn, the connection kept: a subagent's open part continues, its
   * held tail included, in a next turn, which never runs.
   */
  readonly carries: boolean;
  /** What the run's instance protects: the test key, and each server password it gave OpenCode with its `Basic` token. */
  readonly protectedValues: readonly string[];
  /** What the application's call ended with, when it threw. */
  readonly error?: string;
  /** Output count when the application left the turn reader. Cleanup continues without further reader output. */
  readonly readerLeftAt?: number;
}

const isProbe = (output: AgentProviderOutput) => output.kind === 'event' && output.event.type === 'runtime.warning'
  && output.event.payload.code === 'opencode_toast_warning';

/** Runs the recording's steps through the cut's, applying the exit there; later steps never run. */
export async function runCut(name: OpenCodeRecording, events: readonly OpenCodeRecordedEvent[], cut: number, exit: Exit, limitMs = 30_000): Promise<CutRun> {
  const plan = PLANS[name];
  const operation = plan.steps.some((step) => 'operation' in step);
  const scenario = cutScenario(events, cut, exit, operation);
  // The runtime admits nothing after an application's abort or close (its contract), so those exits read the driver's own outputs.
  const harness = await createOpenCodeHarness({ events: [scenario.events], ...(scenario.exitAfterEvent ? { exitAfterEvent: scenario.exitAfterEvent } : {}) },
    { native: exit === 'cancel' || exit === 'close', recordServerPasswords: true });
  const outputs: AgentProviderOutput[] = [];
  const target = windowOf(turnWindows(events), cut);
  let applied = false;
  let closing: Promise<unknown> | undefined;
  let error: string | undefined;
  let readerLeftAt: number | undefined;
  const carries = scenario.events.slice(turnWindows(events)[target]?.start ?? 0).some((entry) => [...ENDS].some((type) => root(entry, type)));
  try {
    // OpenCode crashing before the session opened leaves nothing published.
    const session = await harness.createSession(openCodeSelectedConfiguration([...(plan.selections ?? [])])).catch(() => undefined);
    const protectedValues = () => [OPENCODE_TEST_KEY, ...harness.serverPasswords().flatMap((password) =>
      [password, openCodeBasicAuthorization(password).slice('Basic '.length)])];
    const result = (): CutRun => ({ outputs, workspace: harness.workspace, home: harness.home, step: target, applied, carries,
      protectedValues: protectedValues(), ...(error ? { error } : {}), ...(readerLeftAt === undefined ? {} : { readerLeftAt }) });
    if (!session) return result();
    const controller = new AbortController();
    const close = () => { closing ??= Promise.resolve(session.close({ reason: 'shutdown' })).catch(() => undefined); };
    const act = async () => {
      if (applied || !scenario.probe) return;
      applied = true;
      if (exit === 'cancel') {
        if (!operation) readerLeftAt = outputs.length;
        controller.abort(new DOMException('The caller left at the cut.', 'AbortError'));
      }
      else if (exit === 'close') close();
    };
    let turns = 0;
    const run = async () => {
      for (const step of plan.steps) {
        if ('select' in step) {
          if (turns > target) return;
          await select(session, step.select[0], step.select[1]);
          continue;
        }
        const current = turns;
        turns += 1;
        if (current > target) return;
        const cutting = current === target;
        if ('operation' in step) {
          await operate(session, outputs, cutting ? controller.signal : undefined, async (output) => { if (cutting && isProbe(output)) await act(); });
        } else {
          await turn(session, { ...step.turn, ...(cutting ? { signal: controller.signal } : {}) }, outputs, step.interruptAtAsk, async (output, interrupt) => {
            if (!cutting || !isProbe(output)) return;
            if (exit === 'interrupt') { applied = true; await interrupt(); } else await act();
          });
        }
        if (cutting && exit === 'close') close();
        if (cutting) return;
      }
    };
    const timeout = new AbortController();
    const finished = run().catch((thrown: unknown) => {
      error = thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : String(thrown);
    }).then(() => {
      if (controller.signal.aborted) close();
      return closing;
    });
    await Promise.race([finished, delay(limitMs, undefined, { signal: timeout.signal })
      .then(() => { throw new Error(`${name} cut after event ${cut} by ${exit} did not end within ${limitMs} ms`); })]).finally(() => timeout.abort());
    return result();
  } finally {
    await harness.dispose();
  }
}

type OnOutput = (output: AgentProviderOutput, interrupt: () => Promise<unknown>) => Promise<void>;

async function turn(session: AgentProviderSession, input: AgentProviderStartTurnInput, outputs: AgentProviderOutput[], interruptAtAsk: number | undefined,
  onOutput: OnOutput): Promise<void> {
  const execution = session.startTurn(input);
  const interrupt = async () => session.interruption.kind === 'supported'
    ? session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' }) : undefined;
  let asks = 0;
  for await (const output of execution.outputs) {
    outputs.push(output);
    await onOutput(output, interrupt);
    if (output.kind !== 'event') continue;
    const { event } = output;
    const asked = (event.type === 'request.opened' && event.payload.request.requestKind === 'approval')
      || (event.type === 'runtime.warning' && event.payload.code === 'opencode_request_unreadable');
    if (asked && interruptAtAsk !== undefined && (asks += 1) === interruptAtAsk) {
      await interrupt();
      continue;
    }
    if (event.type === 'request.opened') await execution.resolveRequest({ resolution: answerRequest(event.payload.request) }).catch(() => undefined);
  }
}

async function operate(session: AgentProviderSession, outputs: AgentProviderOutput[], signal: AbortSignal | undefined,
  onOutput: (output: AgentProviderOutput) => Promise<void>): Promise<void> {
  if (session.operations.kind !== 'supported') throw new Error('operations unsupported');
  await session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('compact-1'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('compact-observation'), ...(signal ? { signal } : {}),
    onOutput: async (output) => { outputs.push(output); await onOutput(output); },
  });
}

async function select(session: AgentProviderSession, key: string, optionId: string): Promise<void> {
  if (session.configuration.kind !== 'selectable') throw new Error('configuration not selectable');
  await session.configuration.applyConfigurationSelection({ selection: {
    key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId } } });
}
