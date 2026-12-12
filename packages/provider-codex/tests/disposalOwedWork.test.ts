// ------------------------------------------------------------------------------------------------
//                disposalOwedWork.test.ts - Disposal starts every stop and join at once, admits a registered close's reopen, returns by a deadline from its entry, and a later call drives what is still owed - Dependencies: movedSession, sessionModelCodex
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay, setImmediate as tick } from 'node:timers/promises';

import { parseAgentProviderConversationId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { createCodexScriptResponder, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { createProbedCodexInstance, materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { movedSession, notRestored } from './support/movedSession.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { createModelCodex, MODEL_THREAD, type ModelCodex } from './support/sessionModelCodex.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const resumed = (harness: Awaited<ReturnType<typeof materializeProbedCodexInstance>>, id: string) => {
  assert.equal(harness.adapter.resumption.kind, 'supported');
  return harness.adapter.resumption.resumeSession({
    sessionId: parseAgentSessionId(id), workingDirectory: harness.workingDirectory,
    binding: { conversationId: parseAgentProviderConversationId(MODEL_THREAD) }, configuration: codexTestConfiguration(id),
  });
};

test("disposal stops a session's process no close holds as it starts, whatever another close's home release waits on", async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-dispose-home-'));
  const world = createModelCodex();
  const exits: boolean[] = [];
  const releaseEntered = Promise.withResolvers<void>();
  const releaseHome = Promise.withResolvers<void>();
  const harness = await materializeProbedCodexInstance({
    session() {
      const child = world.spawn();
      const index = exits.push(false) - 1;
      child.process.once('exit', () => { exits[index] = true; });
      return child;
    },
    options: { limits: { requestTimeoutMs: 90, terminationGracePeriodMs: 35, terminationKillWaitMs: 35 },
      async sessionHome(input) {
        return { path: home, async release() {
          if (input.sessionId === 'held') { releaseEntered.resolve(); await releaseHome.promise; }
        } };
      } },
  });
  try {
    const held = await resumed(harness, 'held');
    await resumed(harness, 'independent');
    const closing = Promise.resolve(held.close({ reason: 'other' }));
    await settleWithin(releaseEntered.promise, 'the held home release');
    const disposed = Promise.resolve(harness.instance.dispose()).then(() => 'disposed');
    assert.equal(await Promise.race([disposed, delay(600, 'held')]), 'disposed');
    assert.deepEqual(world.processes.map(({ inputEnded }, index) => [inputEnded, exits[index]]), [[true, true], [true, true]]);
    await closing;
  } finally {
    releaseHome.resolve();
    await waitUntil(() => exits.every(Boolean), 'both exits');
    await harness.dispose();
    await rm(home, { recursive: true, force: true });
  }
});

test('a close registered from a stdin shutdown during disposal reaches Codex again through its own process and restores', async (t) => {
  const { harness, session, world, reasons } = await movedSession(t, 1000);
  world.processes[0]!.codex.ignoreShutdown();
  const disposing = Promise.resolve(harness.instance.dispose());
  await waitUntil(() => world.processes[0]!.inputEnded, 'disposal to end the process input');
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  world.processes[0]!.codex.exit(1);
  await settleWithin(Promise.all([closing, disposing]), 'the close and the disposal');
  assert.deepEqual({ processes: world.processes.length, approval: world.thread().approval, notRestored: notRestored(reasons) },
    { processes: 2, approval: 'on-request', notRestored: 0 });
});

/** A session whose process ignores shutdown and survives SIGKILL until `letExit`, counting the kills. */
async function stubbornSession(validated: boolean, limits: Readonly<Record<string, number>>) {
  const world: ModelCodex = createModelCodex();
  const reasons: string[] = [];
  const kills: NodeJS.Signals[] = [];
  const state = { letExit: false, exited: false };
  const construct = validated ? createProbedCodexInstance : materializeProbedCodexInstance;
  const harness = await construct({
    session() {
      const child = world.spawn();
      child.ignoreShutdown();
      child.process.once('exit', () => { state.exited = true; });
      child.process.kill = (signal = 'SIGTERM') => {
        kills.push(signal as NodeJS.Signals);
        if (signal === 'SIGKILL' && state.letExit) child.exit(null, signal as NodeJS.Signals);
        return true;
      };
      return child;
    },
    options: { onDiagnostic: ({ reasonCode }) => reasons.push(reasonCode), limits },
  });
  assert.equal(harness.adapter.resumption.kind, 'supported');
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.resumption.resumeSession({ sessionId, workingDirectory,
    binding: { conversationId: parseAgentProviderConversationId(MODEL_THREAD) }, configuration: codexTestConfiguration('stubborn') });
  const sigkills = () => kills.filter((signal) => signal === 'SIGKILL').length;
  return { world, harness, session, reasons, state, sigkills };
}

for (const validated of [false, true]) {
  test(`a stop that failed after disposal returned is owed, and the next disposal drives it again (${validated ? 'validated' : 'raw'})`, async () => {
    const run = await stubbornSession(validated, { requestTimeoutMs: 75, terminationGracePeriodMs: 45, terminationKillWaitMs: 45 });
    try {
      const closing = Promise.resolve(run.session.close({ reason: 'other' }));
      const disposing = Promise.resolve(run.harness.instance.dispose());
      void disposing.catch(() => undefined);
      assert.equal(await Promise.race([closing.then(() => 'closed'), delay(500, 'waiting')]), 'closed');
      const first = await settleWithin(disposing, 'the bounded disposal');
      assert.equal((first as { kind?: string } | undefined)?.kind, 'cleanup_owed');
      await waitUntil(() => run.sigkills() === 2, "the disposal's own stop after the close's failed");
      await delay(100);
      assert.ok(run.reasons.includes('codex_app_server_shutdown_timeout'));
      assert.equal(run.state.exited, false);
      run.state.letExit = true;
      await settleWithin(run.harness.instance.dispose(), 'another disposal');
      assert.deepEqual({ exited: run.state.exited, sigkills: run.sigkills() }, { exited: true, sigkills: 3 });
    } finally {
      run.state.letExit = true;
      run.world.processes[0]?.codex.exit(0);
      await run.harness.dispose();
    }
  });

  test(`a stop that failed after the close returned is owed, and the next close drives it again (${validated ? 'validated' : 'raw'})`, async () => {
    const run = await stubbornSession(validated, { requestTimeoutMs: 100, terminationGracePeriodMs: 70, terminationKillWaitMs: 45 });
    try {
      const first = await settleWithin(Promise.resolve(run.session.close({ reason: 'other' })), 'the first close at its deadline');
      assert.equal((first as { kind?: string } | undefined)?.kind, 'cleanup_owed');
      await waitUntil(() => run.reasons.includes('codex_app_server_shutdown_timeout'), 'the first stop to fail and report');
      run.state.letExit = true;
      await settleWithin(Promise.resolve(run.session.close({ reason: 'other' })), 'the next close');
      await waitUntil(() => run.state.exited, 'the exit the next close drove');
      assert.equal(run.sigkills(), 2);
    } finally {
      run.state.letExit = true;
      run.world.processes[0]?.codex.exit(0);
      await run.harness.dispose();
    }
  });
}

test("43 A adjacent A: Codex's dispose counts its deadline from its entry, whatever a synchronous step inside it takes", { timeout: 5_000 }, async (t) => {
  const release = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const respond = createCodexScriptResponder({});
  const child = createScriptedCodexProcess([], (frame, process) => {
    for (const answer of respond(frame)) process.push(answer);
  });
  const harness = await materializeProbedCodexInstance({
    session: () => child,
    options: {
      limits: { requestTimeoutMs: 400, terminationGracePeriodMs: 50, terminationKillWaitMs: 100 },
      sessionHome: async () => ({ path: harness.workingDirectory, async release() { held.resolve(); await release.promise; } }),
    },
  });
  try {
    await harness.adapter.createSession({ sessionId: parseAgentSessionId('dispose-entry'), workingDirectory: harness.workingDirectory,
      configuration: codexTestConfiguration('dispose-entry'), onBindingCreated() {} });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    // The disposal's first read of Codex's output is a synchronous step that takes 75 ms.
    const read = child.process.stdout.read.bind(child.process.stdout);
    let entered = false;
    t.mock.method(child.process.stdout, 'read', (...args: Parameters<typeof read>) => {
      if (!entered) {
        entered = true;
        t.mock.timers.tick(75);
      }
      return read(...args);
    });
    let returnedAt: number | undefined;
    const disposing = Promise.resolve(harness.instance.dispose()).then((outcome) => {
      returnedAt = Date.now();
      return outcome;
    });
    await held.promise;
    t.mock.timers.tick(600 - Date.now());
    await tick();
    const atDeadline = returnedAt;
    t.mock.timers.tick(75);
    await tick();
    assert.deepEqual({ entered, atDeadline, outcome: (await disposing as { kind?: string } | undefined)?.kind },
      { entered: true, atDeadline: 600, outcome: 'cleanup_owed' });
  } finally {
    release.resolve();
    await harness.dispose();
  }
});
