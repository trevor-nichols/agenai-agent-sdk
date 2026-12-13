// ------------------------------------------------------------------------------------------------
//                reopenDisposal.test.ts - A reopen waits for a process's exit alone, disposal admits closes until it ends, and a surviving process's answer counts - Dependencies: movedSession, sessionModelCodex
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentEnvironmentId, parseAgentProviderConversationId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { movedSession, notRestored } from './support/movedSession.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { createModelCodex, MODEL_THREAD } from './support/sessionModelCodex.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

test("a close's reopen waits for the old process's exit alone while the application still holds that process's home release", async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-held-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let leases = 0;
  const { session, world, reasons } = await movedSession(t, 650, undefined, { async sessionHome() {
    const lease = ++leases;
    return { path: home, async release() { if (lease === 1) { entered.resolve(); await held.promise; } } };
  } });
  t.after(() => held.resolve());
  world.hold = (frame) => frame.generation === 1 && frame.method === 'thread/settings/update';
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  await settleWithin(world.holding.promise, 'the restore write');
  world.held.shift()!.release('exit');
  await settleWithin(entered.promise, "the first process's home release");
  const outcome = await settleWithin(closing, 'the close');
  // The held release is still owed: the close reports it, and a later close finishes once it ends.
  assert.deepEqual({ processes: world.processes.length, approval: world.thread().approval, notRestored: notRestored(reasons), outcome: outcome?.kind },
    { processes: 2, approval: 'on-request', notRestored: 0, outcome: 'cleanup_owed' });
  held.resolve();
  assert.equal(await settleWithin(Promise.resolve(session.close({ reason: 'other' })), 'the second close'), undefined);
});

test('an instance still stopping an independent process admits a close after its session process was stopped, which reaches Codex again', async () => {
  const world = createModelCodex();
  const reasons: string[] = [];
  let environmentChild: ScriptedCodexProcess | undefined;
  const harness = await materializeProbedCodexInstance({
    session() {
      const child = world.spawn();
      if (world.processes.length === 2) {
        environmentChild = child;
        child.ignoreShutdown();
      }
      return child;
    },
    options: { limits: { requestTimeoutMs: 650, terminationGracePeriodMs: 750, terminationKillWaitMs: 100 },
      onDiagnostic: ({ reasonCode }) => reasons.push(reasonCode) },
  });
  try {
    assert.equal(harness.adapter.resumption.kind, 'supported');
    const { sessionId, workingDirectory } = codexSessionInput(harness);
    const session = await harness.adapter.resumption.resumeSession({ sessionId, workingDirectory,
      binding: { conversationId: parseAgentProviderConversationId(MODEL_THREAD) },
      configuration: codexTestConfiguration('late-close', { approval_policy: 'codex-default' }) });
    await applySelection(session, 'approval_policy', 'never');
    await Array.fromAsync(session.startTurn({ turnId: parseAgentTurnId('move-setting'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }] }).outputs);
    world.hold = ({ generation, method }) => generation === 2 && method === 'config/read';
    assert.equal(harness.instance.environment.kind, 'read');
    const environment = Promise.resolve(harness.instance.environment.readEnvironment({ environmentId: parseAgentEnvironmentId('close-edge'),
      workingDirectory: harness.workingDirectory, configuration: codexTestConfiguration('late-close'), signal: new AbortController().signal })).catch(() => undefined);
    await settleWithin(world.holding.promise, 'the independent process reading its configuration');
    let disposed = false;
    const disposal = Promise.resolve(harness.instance.dispose()).finally(() => { disposed = true; });
    void disposal.catch(() => undefined);
    try {
      await waitUntil(() => world.log.some(({ kind, generation }) => kind === 'exited' && generation === 1), 'the session process to exit');
      await delay(40);
      assert.equal(disposed, false);
      await settleWithin(Promise.resolve(session.close({ reason: 'other' })), 'the close');
      assert.deepEqual({ processes: world.processes.length, approval: world.thread().approval, notRestored: notRestored(reasons) },
        { processes: 3, approval: 'on-request', notRestored: 0 });
    } finally {
      environmentChild!.exit(0);
      await Promise.allSettled([environment, disposal]);
    }
  } finally { await harness.dispose(); }
});

test("a session home release that fails during the disposal is owed work: a close registered after it is admitted and reaches Codex again", async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-failed-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const world = createModelCodex();
  const reasons: string[] = [];
  const releaseFailed = Promise.withResolvers<void>();
  let environmentChild: ScriptedCodexProcess | undefined;
  let leases = 0;
  const harness = await materializeProbedCodexInstance({
    session() {
      const child = world.spawn();
      if (world.processes.length === 2) {
        environmentChild = child;
        child.ignoreShutdown();
      }
      return child;
    },
    options: { limits: { requestTimeoutMs: 650, terminationGracePeriodMs: 750, terminationKillWaitMs: 100 },
      onDiagnostic: ({ reasonCode }) => reasons.push(reasonCode),
      async sessionHome() {
        const lease = ++leases;
        let failed = false;
        return { path: home, async release() {
          if (lease !== 1 || failed) return;
          failed = true;
          releaseFailed.resolve();
          throw new Error('The session home could not be released.');
        } };
      } },
  });
  try {
    assert.equal(harness.adapter.resumption.kind, 'supported');
    const { sessionId, workingDirectory } = codexSessionInput(harness);
    const session = await harness.adapter.resumption.resumeSession({ sessionId, workingDirectory,
      binding: { conversationId: parseAgentProviderConversationId(MODEL_THREAD) },
      configuration: codexTestConfiguration('failed-home', { approval_policy: 'codex-default' }) });
    await applySelection(session, 'approval_policy', 'never');
    await Array.fromAsync(session.startTurn({ turnId: parseAgentTurnId('move-setting'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }] }).outputs);
    world.hold = ({ generation, method }) => generation === 2 && method === 'config/read';
    assert.equal(harness.instance.environment.kind, 'read');
    const environment = Promise.resolve(harness.instance.environment.readEnvironment({ environmentId: parseAgentEnvironmentId('failed-home'),
      workingDirectory: harness.workingDirectory, configuration: codexTestConfiguration('failed-home'), signal: new AbortController().signal })).catch(() => undefined);
    await settleWithin(world.holding.promise, 'the independent process reading its configuration');
    const disposal = Promise.resolve(harness.instance.dispose());
    void disposal.catch(() => undefined);
    try {
      await settleWithin(releaseFailed.promise, "the session process's failed home release");
      await delay(40);
      await settleWithin(Promise.resolve(session.close({ reason: 'other' })).catch(() => undefined), 'the close');
      assert.deepEqual({ processes: world.processes.length, approval: world.thread().approval, notRestored: notRestored(reasons) },
        { processes: 3, approval: 'on-request', notRestored: 0 });
    } finally {
      environmentChild!.exit(0);
      await Promise.allSettled([environment, disposal]);
    }
  } finally { await harness.dispose(); }
});

test("a process whose output stream is lost and which then exits with time left is replaced, and the restore goes through the new one", async (t) => {
  const { session, world, reasons } = await movedSession(t, 650, (child) => { child.ignoreShutdown(); });
  world.hold = ({ method, generation }) => generation === 1 && method === 'thread/settings/update';
  const closing = Promise.resolve(session.close({ reason: 'shutdown' }));
  try {
    await settleWithin(world.holding.promise, 'the first restore on the wire');
    world.processes[0]!.codex.process.stdout.emit('error', new Error('The output stream was lost.'));
    world.processes[0]!.codex.exit(0);
    await settleWithin(closing, 'the close');
    assert.deepEqual({ processes: world.processes.length, approval: world.thread().approval, notRestored: notRestored(reasons) },
      { processes: 2, approval: 'on-request', notRestored: 0 });
  } finally { world.processes[0]!.codex.exit(0); }
});

test("an instance's disposal does not report completion while a close registered during it still reaches Codex", async () => {
  const world = createModelCodex();
  const reasons: string[] = [];
  let environmentChild: ScriptedCodexProcess | undefined;
  const harness = await materializeProbedCodexInstance({
    session() {
      const child = world.spawn();
      if (world.processes.length === 2) {
        environmentChild = child;
        child.ignoreShutdown();
      }
      return child;
    },
    options: { limits: { requestTimeoutMs: 650, terminationGracePeriodMs: 750, terminationKillWaitMs: 100 },
      onDiagnostic: ({ reasonCode }) => reasons.push(reasonCode) },
  });
  try {
    assert.equal(harness.adapter.resumption.kind, 'supported');
    const { sessionId, workingDirectory } = codexSessionInput(harness);
    const session = await harness.adapter.resumption.resumeSession({ sessionId, workingDirectory,
      binding: { conversationId: parseAgentProviderConversationId(MODEL_THREAD) },
      configuration: codexTestConfiguration('sealed', { approval_policy: 'codex-default' }) });
    await applySelection(session, 'approval_policy', 'never');
    await Array.fromAsync(session.startTurn({ turnId: parseAgentTurnId('move-setting'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }] }).outputs);
    world.hold = ({ generation, method }) => generation === 2 && method === 'config/read';
    assert.equal(harness.instance.environment.kind, 'read');
    const environment = Promise.resolve(harness.instance.environment.readEnvironment({ environmentId: parseAgentEnvironmentId('sealed'),
      workingDirectory: harness.workingDirectory, configuration: codexTestConfiguration('sealed'), signal: new AbortController().signal })).catch(() => undefined);
    await settleWithin(world.holding.promise, 'the independent process reading its configuration');
    let settledWith: unknown = 'pending';
    const disposal = Promise.resolve(harness.instance.dispose()).then((outcome) => { settledWith = outcome; });
    try {
      await waitUntil(() => world.log.some(({ kind, generation }) => kind === 'exited' && generation === 1), 'the session process to exit');
      // The close's own process holds its thread resume; the independent process then exits, ending every other part.
      world.hold = ({ generation, method }) => generation === 3 && method === 'thread/resume';
      const closing = Promise.resolve(session.close({ reason: 'other' }));
      await waitUntil(() => world.held.some(({ frame }) => frame.generation === 3), "the close's process resuming the thread");
      environmentChild!.exit(0);
      await delay(150);
      assert.equal(settledWith, 'pending', "the disposal completed while the close's process still ran");
      for (const { release } of world.held.splice(0)) release('accepted');
      await settleWithin(closing, 'the close');
      await settleWithin(disposal, 'the disposal');
    } finally {
      environmentChild!.exit(0);
      for (const { release } of world.held.splice(0)) release('exit');
      await Promise.allSettled([environment, disposal]);
    }
  } finally { await harness.dispose(); }
});

test("a process that survives its stop and then accepts the restore leaves the receipt open until its answer, which is reported", async (t) => {
  const { session, world, reasons } = await movedSession(t, 120, (child) => {
    child.ignoreShutdown();
    child.process.kill = () => true;
  });
  world.hold = ({ method }) => method === 'thread/settings/update';
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  try {
    await settleWithin(world.holding.promise, 'the settings restore request');
    assert.equal((await settleWithin(closing, 'the close deadline'))?.kind, 'cleanup_owed');
    await waitUntil(() => reasons.includes('codex_app_server_shutdown_timeout'), 'the failed stop');
    const atFailedStop = reasons.filter((reason) => reason.startsWith('codex_settings_'));
    world.held.shift()!.release('accepted');
    await waitUntil(() => reasons.includes('codex_settings_restored'), 'the late answer to be reported');
    assert.deepEqual({ atFailedStop, setting: world.thread().approval, reports: reasons.filter((reason) => reason.startsWith('codex_settings_')) },
      { atFailedStop: ['codex_settings_restore_unconfirmed'], setting: 'on-request', reports: ['codex_settings_restore_unconfirmed', 'codex_settings_restored'] });
  } finally { world.processes[0]!.codex.exit(0); }
});

test("a restore on the wire whose output stream is lost settles only once the process's exit is observed", async (t) => {
  let obey: (() => void) | undefined;
  const { session, world, reasons } = await movedSession(t, 120, (child) => { obey = child.ignoreShutdown(); });
  world.hold = ({ method }) => method === 'thread/settings/update';
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  try {
    await settleWithin(world.holding.promise, 'the settings restore request');
    world.processes[0]!.codex.process.stdout.emit('error', new Error('The output stream was lost.'));
    assert.equal((await settleWithin(closing, 'the close deadline'))?.kind, 'cleanup_owed');
    await delay(200);
    const beforeExit = reasons.filter((reason) => reason.startsWith('codex_settings_'));
    obey?.();
    world.processes[0]!.codex.exit(0);
    await waitUntil(() => reasons.includes('codex_call_unanswered_at_exit'), 'the exit to settle the restore receipt');
    assert.deepEqual(beforeExit, ['codex_settings_restore_unconfirmed']);
    assert.deepEqual(reasons.filter((reason) => reason.startsWith('codex_settings_')), beforeExit);
  } finally { world.processes[0]!.codex.exit(0); }
});
