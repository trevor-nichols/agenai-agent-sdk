// ------------------------------------------------------------------------------------------------
//                sessionCloseEdges.test.ts - A close at a process stopping for a reopen, at a compaction the application left, and at a late plan return - Dependencies: sessionModelCodex, closeHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { closeHarness } from './support/closeHarness.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { movedSession as moved, writesAfter } from './support/movedSession.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { MODEL_THREAD } from './support/sessionModelCodex.js';

test('a close returns at its deadline while a process stopping for a sandbox reopen takes its whole grace, and opens no other', async (t) => {
  const stdinEnded = Promise.withResolvers<void>();
  const signals: NodeJS.Signals[] = [];
  const { session, world, turn } = await moved(t, 100, (process) => {
    // Codex ignores the end of its input and SIGTERM: only SIGKILL ends it.
    const obey = process.ignoreShutdown();
    process.process.stdin.once('finish', () => stdinEnded.resolve());
    const child = process.process as unknown as { kill(signal?: NodeJS.Signals): boolean };
    const send = child.kill.bind(child);
    child.kill = (signal = 'SIGTERM') => {
      signals.push(signal);
      if (signal === 'SIGKILL') obey();
      return send(signal);
    };
  });
  await applySelection(session, 'sandbox_mode', 'danger-full-access');
  const replacement = turn('replace').catch(() => undefined);
  await settleWithin(stdinEnded.promise, 'the old process to be asked to stop');
  const began = performance.now();
  await settleWithin(session.close({ reason: 'other' }), 'the close', 2_500);
  const elapsed = Math.round(performance.now() - began);
  await settleWithin(replacement, 'the turn');
  await waitUntil(() => world.processes[0]!.codex.killed(), 'the old process to be ended after its grace', 10_000);
  await delay(200);
  assert.deepEqual({ bounded: elapsed < 350, processes: world.processes.length, signals },
    { bounded: true, processes: 1, signals: ['SIGTERM', 'SIGKILL'] }, `the close took ${elapsed} ms of its 100 ms deadline`);
});

test('a compaction whose application output observer rejects still holds the session until Codex ends its native turn', async (t) => {
  const { session, world, compaction, process, reasons } = await moved(t, 300);
  world.turnsRun = true;
  const observed = Promise.withResolvers<void>();
  const operation = compaction(() => {
    observed.resolve();
    throw new Error('application output observer rejected');
  }).catch(() => undefined);
  await waitUntil(() => world.running() !== null, 'the native compaction to start');
  const nativeTurnId = world.running()!;
  process().push({ method: 'warning', params: { threadId: MODEL_THREAD, message: 'Codex is close to the context window.' } });
  await settleWithin(observed.promise, 'the output observer to run');
  assert.equal(reasons.filter((reason) => reason === 'codex_application_callback_failed').length, 1);
  assert.equal(world.running(), nativeTurnId);
  assert.throws(() => session.startTurn({ turnId: parseAgentTurnId('beside'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }] }), /operation/u);
  const cutoff = world.log.length;
  await settleWithin(session.close({ reason: 'other' }), 'the close');
  assert.deepEqual(writesAfter(world, cutoff), [['turn/interrupt', nativeTurnId, nativeTurnId], ['thread/settings/update', null, 'on-request']]);
  await settleWithin(operation, 'the compaction after close');
});

test("a close names a compaction's native turn from Codex's own notification, however the application paused its output", async (t) => {
  const { world, compaction, process, reasons, session } = await moved(t, 300);
  world.turnsRun = true;
  world.hold = ({ method }) => method === 'thread/compact/start';
  const paused = Promise.withResolvers<void>();
  const consume = Promise.withResolvers<void>();
  const operation = compaction((output) => {
    if (output.kind !== 'event' || output.event.type !== 'runtime.warning') return;
    paused.resolve();
    return consume.promise;
  }).catch((error: unknown) => error);
  try {
    await settleWithin(world.holding.promise, 'the native compaction request');
    // A warning Codex writes before the turn: the application stops on it, before reading the turn's start.
    process().push({ method: 'warning', params: { threadId: MODEL_THREAD, message: 'Codex is close to the context window.' } });
    world.held.shift()!.release('accepted');
    await settleWithin(paused.promise, 'the application to pause before the native turn');
    assert.ok(world.running());
    const cutoff = world.log.length;
    await settleWithin(session.close({ reason: 'other' }), 'the close');
    assert.deepEqual({
      writes: writesAfter(world, cutoff).map(([method]) => method),
      approval: world.thread().approval,
      notRestored: reasons.filter((reason) => reason === 'codex_settings_not_restored').length,
    }, { writes: ['turn/interrupt', 'thread/settings/update'], approval: 'on-request', notRestored: 0 });
  } finally {
    consume.resolve();
    await settleWithin(operation, 'the compaction after the close');
  }
});

test("a plan return Codex answers after its own timeout but within the close's deadline still settles from that answer", async (t) => {
  const codex = await closeHarness(t, { running: { endFirst: true }, holdPlanReturn: true, holdCloseRestore: true, requestTimeoutMs: 400 });
  await applySelection(codex.session, 'approval_policy', 'never');
  const reading = Array.fromAsync(codex.start('plan-awaiting-return', 'plan').outputs);
  await settleWithin(codex.turnStarted, 'the plan turn to start');
  codex.finishTurn();
  const acknowledge = await settleWithin(codex.returning, 'the plan return to reach Codex');
  // The close begins 225 ms into the update's 400 ms; Codex answers it 65 ms past that, inside the close's 400 ms.
  await delay(225);
  const closing = Promise.resolve(codex.session.close({ reason: 'other' }));
  await delay(240);
  acknowledge();
  (await settleWithin(codex.restoring, "the close's restore"))();
  await settleWithin(closing, 'the close');
  await settleWithin(reading, 'the plan turn');
  assert.deepEqual(codex.sent.filter(({ method }) => method === 'thread/settings/update')
    .map(({ params }) => [params.approvalPolicy, (params.collaborationMode as { mode?: string } | undefined)?.mode]),
  [[undefined, 'default'], ['on-request', undefined]]);
});
