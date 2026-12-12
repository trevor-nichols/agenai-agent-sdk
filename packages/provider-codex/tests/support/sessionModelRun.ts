// ------------------------------------------------------------------------------------------------
//                sessionModelRun.ts - One schedule through the real session API on the model's Codex, and what it observed - Dependencies: sessionModelCodex, fixesProbedInstance
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentEnvironmentId, parseAgentOperationId, parseAgentOperationInvocationId, parseAgentProviderConversationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../../src/node/interactionCatalog.js';
import { codexSessionInput } from './codexHarness.js';
import { applySelection } from './effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance } from './fixesProbedInstance.js';
import { createModelCodex, MODEL_THREAD, quiet, type Received } from './sessionModelCodex.js';
import { MODEL_DEADLINE_MS, outcomeOf, SLOW_STEP_MS, type Cut, type ModelOutcome, type Observation, type Schedule } from './sessionModelSchedule.js';

type Repeat = { -readonly [Key in keyof Observation['repeats'][number]]: Observation['repeats'][number][Key] };
import { codexTestConfiguration } from './testConfiguration.js';

/** How long a slow-exit process runs on after its input ends: inside the grace, so no signal is needed. */
const SLOW_EXIT_MS = 100;
const REOPEN_CUTS = new Set<Cut>(['initialize', 'config/read', 'thread/resume']);

/** Whether `promise` settled within `ms`; the timer holds the event loop, so a promise left pending fails its schedule. */
const within = <T>(promise: Promise<T>, ms: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise.then(() => true, () => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); })])
    .finally(() => clearTimeout(timer));
};
const until = async (condition: () => boolean, ms: number) => {
  const end = performance.now() + ms;
  while (!condition()) {
    if (performance.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return true;
};

/** The run's fake clock, which a synchronous step moves on by itself. */
export interface ModelClock { advance(ms: number): void }

export async function runSchedule(schedule: Schedule, clock: ModelClock): Promise<Observation> {
  const world = createModelCodex();
  /** Inside the public cleanup call about to begin, the first read of any running process's output takes `SLOW_STEP_MS`. */
  const slowStep = () => {
    if (!schedule.slowStep) return;
    let taken = false;
    for (const { codex } of world.processes) {
      const stdout = codex.process.stdout;
      const read = stdout.read.bind(stdout);
      stdout.read = (...args: Parameters<typeof read>) => {
        stdout.read = read;
        if (!taken) {
          taken = true;
          clock.advance(SLOW_STEP_MS);
        }
        return read(...args);
      };
    }
  };
  const reasons: string[] = [];
  const selections: (readonly [string, string])[] = [];
  const warnings: string[] = [];
  let again: Promise<unknown> | undefined;
  let closeAgain: (by: Repeat['by']) => Promise<unknown> = () => Promise.resolve();
  const repeats: Repeat[] = [];
  const releaseHeld = Promise.withResolvers<void>();
  let releaseFailed = false;
  let leases = 0;
  let ignoreNext = false;
  const home = schedule.heldRelease || schedule.failedRelease ? await mkdtemp(join(tmpdir(), 'codex-model-home-')) : undefined;
  const grace = schedule.cut === 'stopping' || schedule.stubborn || schedule.disposal === 'independent' ? 1_000 : 150;
  const harness = await materializeProbedCodexInstance({
    session: () => {
      const child = world.spawn();
      // The environment read's process ignores its input's end and SIGTERM: only the disposal's SIGKILL ends it.
      if (ignoreNext) world.stubborn(world.processes.length);
      else if (schedule.slowExit) world.slowExit(world.processes.length, SLOW_EXIT_MS);
      ignoreNext = false;
      return child;
    },
    options: {
      ...(home === undefined ? {} : { async sessionHome() {
        const lease = ++leases;
        world.home(lease, 'acquired');
        return { path: home, async release() {
          if (lease === 1 && schedule.failedRelease && !releaseFailed) {
            releaseFailed = true;
            world.home(lease, 'release_failed');
            throw new Error('the session home could not be released');
          }
          if (lease === 1 && schedule.heldRelease) await releaseHeld.promise;
          world.home(lease, 'released');
        } };
      } }),
      onDiagnostic(diagnostic) {
        reasons.push(diagnostic.reasonCode);
        world.report(diagnostic.reasonCode);
        if (schedule.again && world.closedAt !== undefined && again === undefined) again = closeAgain('observer');
        if (schedule.reporterThrows) throw new Error('The application diagnostic observer threw.');
      },
      environmentAuthority: () => 'fixed',
      // A short grace, so a process that ignores its shutdown is ended within each run's observation.
      // A process stopping at the close's cut takes longer than the deadline to end.
      limits: { requestTimeoutMs: MODEL_DEADLINE_MS, terminationGracePeriodMs: grace, terminationKillWaitMs: 100 },
    },
  });
  try {
    const { sessionId, workingDirectory } = codexSessionInput(harness);
    if (harness.adapter.resumption.kind !== 'supported') throw new Error('The model needs resumption.');
    const session = await harness.adapter.resumption.resumeSession({ sessionId, workingDirectory,
      configuration: codexTestConfiguration('model', { approval_policy: 'codex-default', sandbox_mode: 'codex-default', model: 'codex-default' }),
      binding: { conversationId: parseAgentProviderConversationId(MODEL_THREAD) } });
    closeAgain = (by) => {
      const repeat: Repeat = { by, calledAt: performance.now(), returnedAt: undefined, outcome: { kind: 'pending' }, returnedSeq: 0 };
      repeats.push(repeat);
      return Promise.allSettled([session.close({ reason: 'other' })]).then(([settled]) => {
        repeat.outcome = outcomeOf(settled!);
        repeat.returnedSeq = world.log.length;
        repeat.returnedAt = performance.now();
      });
    };
    let turns = 0;
    /** Only the action's warnings count: the prelude's turns ended before any close. */
    let acting = false;
    const turn = async (mode: 'default' | 'plan') => {
      const { outputs } = session.startTurn({ turnId: parseAgentTurnId(`model-turn-${++turns}`), parts: [{ type: 'text', text: 'Continue.' }], interactionMode: mode });
      for await (const output of outputs) {
        if (acting && output.kind === 'event' && output.event.type === 'runtime.warning') warnings.push((output.event.payload as { code: string }).code);
      }
    };
    const select = async (key: string, value: string) => { selections.push([key, value]); await applySelection(session, key, value); };

    if (schedule.prelude !== 'none' && schedule.prelude !== 'sandbox-only') await select('approval_policy', 'never');
    if (['moved', 'sandbox', 'discarded'].includes(schedule.prelude)) await turn('default');
    if (schedule.prelude === 'discarded') {
      world.exitAtModes = true;
      await turn('plan').catch(() => undefined);
      world.exitAtModes = false;
    }
    if (schedule.prelude === 'sandbox' || schedule.prelude === 'sandbox-only') await select('sandbox_mode', 'danger-full-access');
    await quiet(world);

    const generationAtAction = world.processes.length;
    if (schedule.cut === 'stopping') world.stubborn(generationAtAction);
    world.warnBeforeCompaction = schedule.observer === 'pauses';
    world.turnsRun = schedule.cut === 'running' || schedule.cut === 'turn/start' || schedule.cut === 'thread/compact/start' || REOPEN_CUTS.has(schedule.cut);
    world.interrupt = schedule.interrupt;
    let restoreHeld = false;
    let environmentGeneration = 0;
    world.hold = (frame: Received) => {
      if (frame.generation === environmentGeneration) return frame.method === 'config/read';
      if (schedule.cut === 'restore') {
        if (restoreHeld || world.closedAt === undefined || frame.method !== 'thread/settings/update') return false;
        restoreHeld = true;
        world.writeFails = (each) => each === frame && schedule.answer === 'write-error';
        // Codex answers the close's restore as the schedule says, a moment after it arrives, or past its request timeout.
        setTimeout(() => world.held.shift()?.release(schedule.answer), schedule.late ? 1.2 * MODEL_DEADLINE_MS : 5);
        return true;
      }
      if (world.held.length > 0 || world.closedAt !== undefined) return false;
      if (REOPEN_CUTS.has(schedule.cut)) return frame.method === schedule.cut && frame.generation > generationAtAction;
      if (schedule.cut === 'plan-return') return frame.method === 'thread/settings/update' && frame.params.collaborationMode !== undefined;
      return frame.method === schedule.cut;
    };
    acting = true;
    let action: Promise<unknown> = Promise.resolve();
    const consume = Promise.withResolvers<void>();
    const onOutput = schedule.observer === 'rejects'
      ? (output: AgentProviderOutput) => { if (output.kind === 'event') throw new Error('The application output observer rejected.'); }
      : schedule.observer === 'pauses' ? (output: AgentProviderOutput) => (output.kind === 'event' ? consume.promise : undefined) : undefined;
    if (schedule.action === 'turn' || schedule.action === 'plan') action = turn(schedule.action === 'plan' ? 'plan' : 'default');
    if (schedule.action === 'compaction' && session.operations.kind === 'supported') {
      action = Promise.resolve(session.operations.invokeOperation({
        invocation: { invocationId: parseAgentOperationInvocationId('model-compaction'), operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('model-compaction'),
        ...(onOutput === undefined ? {} : { onOutput }),
      }));
    }
    action.catch(() => undefined);
    const cutReached = schedule.cut === 'none' || schedule.cut === 'restore' ? true
      : schedule.cut === 'running' ? await until(() => world.running() !== null, 3_000)
        : schedule.cut === 'stopping' ? await until(() => world.processes[generationAtAction - 1]!.inputEnded, 3_000)
          : await within(world.holding.promise, 3_000);
    const heldAt = performance.now();
    if (!schedule.atReceipt) await quiet(world);
    // The plan return went at `heldAt`: the close begins inside its own timeout, and Codex answers past that timeout.
    if (schedule.late) await new Promise((resolve) => setTimeout(resolve, heldAt + 0.55 * MODEL_DEADLINE_MS - performance.now()));
    // A turn asked for while the compaction runs, which the session refuses rather than send beside it.
    if (schedule.action === 'compaction' && schedule.cut === 'running') {
      try {
        void turn('default').catch(() => undefined);
      } catch { /* refused while the compaction runs */ }
      await quiet(world);
    }

    if (schedule.stubborn) world.stubborn(world.processes.length);
    // An environment read's process holds its configuration read and ignores its shutdown, so the disposal begun now
    // stays under way: the session's process, which no close holds yet, is stopped, and the close begins inside it.
    let disposing: Promise<unknown> | undefined;
    let disposalStarted = 0;
    let disposalReturnedIn: number | undefined;
    let disposalOutcome: ModelOutcome = { kind: 'pending' };
    let disposalReturnedSeq = 0;
    const dispose = () => {
      disposalStarted = performance.now();
      slowStep();
      disposing = Promise.allSettled([harness.instance.dispose()]).then(([settled]) => {
        disposalOutcome = outcomeOf(settled!);
        disposalReturnedSeq = world.log.length;
        disposalReturnedIn = performance.now() - disposalStarted;
      });
    };
    let environment: Promise<unknown> = Promise.resolve();
    if (schedule.disposal === 'independent') {
      environmentGeneration = world.processes.length + 1;
      ignoreNext = true;
      if (harness.instance.environment.kind === 'read') {
        environment = Promise.resolve(harness.instance.environment.readEnvironment({ environmentId: parseAgentEnvironmentId('model-environment'),
          workingDirectory: harness.workingDirectory, configuration: codexTestConfiguration('model'), signal: new AbortController().signal })).catch(() => undefined);
      }
      await until(() => world.held.some(({ frame }) => frame.generation === environmentGeneration), 3_000);
      dispose();
      await until(() => world.processes.slice(0, environmentGeneration - 1).every(({ exited, codex }) => exited || codex.killed()), 3_000);
    }
    const threadAtClose = world.thread();
    const cutSeq = world.log.length;
    world.delayAfterClose = schedule.slow ? MODEL_DEADLINE_MS * 0.9 : 0;
    const closedAt = world.closedAt = performance.now();
    let resolvedAt: number | undefined;
    let closeOutcome: ModelOutcome = { kind: 'pending' };
    let closeReturnedSeq = 0;
    slowStep();
    const closing = Promise.allSettled([session.close({ reason: 'other' })]).then(([settled]) => {
      closeOutcome = outcomeOf(settled!);
      closeReturnedSeq = world.log.length;
      resolvedAt = performance.now();
    });
    if (schedule.disposal === 'with-close') dispose();
    const second = schedule.again ? closeAgain('caller') : Promise.resolve();
    for (const { release } of world.held.splice(0).filter(({ frame }) => frame.generation !== environmentGeneration)) {
      if (schedule.slow) setTimeout(() => release(schedule.answer), world.delayAfterClose);
      else if (schedule.late) setTimeout(() => release(schedule.answer), heldAt + 1.15 * MODEL_DEADLINE_MS - performance.now());
      else release(schedule.answer);
    }
    await within(closing, 6 * MODEL_DEADLINE_MS);
    await within(Promise.all([second, again]), 2 * MODEL_DEADLINE_MS);
    const disposalDeadline = MODEL_DEADLINE_MS + 2 * grace + 100;
    if (disposing) await within(disposing, disposalDeadline + MODEL_DEADLINE_MS);
    const disposalReturned = disposalReturnedIn;
    releaseHeld.resolve();
    for (const { release } of world.held.splice(0)) release('exit');
    await within(environment, 2 * MODEL_DEADLINE_MS);
    consume.resolve();
    const actionSettled = await within(action, 4 * MODEL_DEADLINE_MS);
    // A shutdown the close left to run on in its grace ends within it: every process is reaped.
    await until(() => world.processes.every(({ codex, exited }) => exited || codex.killed()), 3_000);
    await quiet(world);
    const count = (reason: string) => reasons.filter((each) => each === reason).length;
    return {
      schedule, log: [...world.log], cutSeq, closedAt, resolvedAt, closeOutcome, closeReturnedSeq, threadAtClose, finalThread: world.thread(), startedTurns: world.startedTurns,
      reports: { notRestored: count('codex_settings_not_restored'), notApplied: count('codex_settings_not_applied') },
      selections, warnings, actionSettled, cutReached,
      processes: world.processes.map(({ codex, exited, signals }) => ({ killed: codex.killed(), exited, signals: [...signals] })),
      environmentGeneration,
      repeats,
      disposal: schedule.disposal === 'none' ? undefined : { returnedIn: disposalReturned, deadline: disposalDeadline, outcome: disposalOutcome, returnedSeq: disposalReturnedSeq },
    };
  } finally {
    releaseHeld.resolve();
    await harness.dispose();
    if (home) await rm(home, { recursive: true, force: true });
  }
}
