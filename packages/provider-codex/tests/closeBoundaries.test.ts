// ------------------------------------------------------------------------------------------------
//                closeBoundaries.test.ts - The close's one deadline race at each exported close, an answer during Codex's shutdown grace, and work past an expired deadline - Dependencies: client, sessionOwner, teardown, movedSession, fixesProbedInstance
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentProviderConversationId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { CodexAppServerClient, CodexAppServerRequestError } from '../src/node/client.js';
import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import type { CodexProviderLimits } from '../src/options.js';
import { createCodexSessionOwner } from '../src/node/session/sessionOwner.js';
import { createScriptedCodexAppServerTransport } from '../src/node/transport.js';
import { codexUntilAborted } from '../src/node/turn/teardown.js';
import { codexSessionInput } from './support/codexHarness.js';
import { createProbedCodexInstance, materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { movedSession } from './support/movedSession.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { createModelCodex, MODEL_THREAD } from './support/sessionModelCodex.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

test('a close returns at its deadline while the seal still waits on an ingress drain', async () => {
  const base = createScriptedCodexAppServerTransport();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const client = new CodexAppServerClient({ transport: {
    ...base,
    takeAcceptedMessage: () => undefined,
    async receive(signal) {
      started.resolve();
      try { return await base.receive(signal); } finally { await release.promise; }
    },
  } });
  const watch = client.watchTurnStart('thread');
  await started.promise;
  const owner = createCodexSessionOwner();
  let returned = false;
  const close = owner.close(25, () => client.sealForClose(), () => client.close()).then(() => { returned = true; });
  try {
    await delay(120);
    assert.equal(returned, true);
  } finally {
    release.resolve();
    watch.cancel();
    await close;
  }
});

test("a settings write already sent takes Codex's refusal while its process shuts down", async () => {
  const base = createScriptedCodexAppServerTransport();
  const written = Promise.withResolvers<string | number>();
  const shutting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const client = new CodexAppServerClient({ transport: {
    ...base,
    takeAcceptedMessage: () => undefined,
    async send(frame) {
      await base.send(frame);
      if ('method' in frame && 'id' in frame) written.resolve(frame.id);
    },
    async close() { shutting.resolve(); await release.promise; await base.close(); },
  } });
  const answer = client.updateThreadSettings({ threadId: 'thread', effort: 'low' }).then(() => 'accepted', (error: unknown) => error);
  const id = await written.promise;
  const closing = client.close();
  try {
    await shutting.promise;
    base.push({ id, error: { code: -32600, message: 'Codex declined the write.' } });
    assert.ok(await Promise.race([answer, delay(150, 'pending')]) instanceof CodexAppServerRequestError);
  } finally {
    release.resolve();
    await closing;
  }
});

test('work that rejects after its deadline had already expired stays observed', async (t) => {
  const unhandled: unknown[] = [];
  const collect = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', collect);
  t.after(() => { process.off('unhandledRejection', collect); });
  const work = Promise.withResolvers<void>();
  await assert.rejects(codexUntilAborted(work.promise, AbortSignal.abort(new Error('close deadline'))), /close deadline/u);
  work.reject(new Error('late work'));
  await delay(30);
  assert.deepEqual(unhandled, []);
});

test("a restore already sent takes Codex's late refusal during the shutdown grace, after the close's deadline ended its wait", async (t) => {
  const { harness, session, world } = await movedSession(t, 180);
  const answer = Promise.withResolvers<unknown>();
  const update = CodexAppServerClient.prototype.updateThreadSettings;
  t.mock.method(CodexAppServerClient.prototype, 'updateThreadSettings', function (this: CodexAppServerClient, ...args: Parameters<typeof update>) {
    const pending = update.apply(this, args);
    void pending.then(answer.resolve, answer.resolve);
    return pending;
  });
  world.processes[0]!.codex.ignoreShutdown();
  world.hold = (frame) => frame.method === 'thread/settings/update';
  const closing = session.close({ reason: 'other' });
  await settleWithin(world.holding.promise, 'the restore write');
  await settleWithin(closing, "the close's deadline");
  await waitUntil(() => world.processes[0]!.inputEnded, 'the shutdown grace');
  try {
    world.held.shift()!.release('refused');
    assert.ok(await settleWithin(answer.promise, "Codex's refusal") instanceof CodexAppServerRequestError);
  } finally {
    world.processes[0]!.codex.exit(0);
    await settleWithin(harness.instance.dispose(), 'the disposal');
  }
});

/** A resumed session whose home's release fails `failures` times, then waits for `release`. */
async function heldHomeSession(t: TestContext, failures: number, limits: CodexProviderLimits) {
  const home = await mkdtemp(join(tmpdir(), 'codex-held-home-'));
  const world = createModelCodex();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  const harness = await materializeProbedCodexInstance({
    session: () => world.spawn(),
    options: {
      limits,
      async sessionHome() {
        return { path: home, async release() {
          if (++attempts <= failures) throw new Error('the home release failed once');
          entered.resolve();
          await release.promise;
        } };
      },
    },
  });
  t.after(async () => { release.resolve(); await harness.dispose(); await rm(home, { recursive: true, force: true }); });
  assert.equal(harness.adapter.resumption.kind, 'supported');
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.resumption.resumeSession({
    sessionId, workingDirectory, configuration: codexTestConfiguration('held-home'),
    binding: { conversationId: parseAgentProviderConversationId(MODEL_THREAD) },
  });
  return { harness, session, entered: entered.promise, release: () => release.resolve() };
}

test('a session close called again after a failed cleanup returns at its own deadline while the retry waits on the home release', async (t) => {
  const { session, entered, release } = await heldHomeSession(t, 1, { requestTimeoutMs: 100 });
  await assert.rejects(Promise.resolve(session.close({ reason: 'other' })), /the home release failed once/u);
  const retry = Promise.resolve(session.close({ reason: 'other' }));
  try {
    await settleWithin(entered, 'the cleanup retry');
    assert.equal(await Promise.race([retry.then(() => 'closed'), delay(350, 'held')]), 'closed');
  } finally {
    release();
    await settleWithin(retry, 'the retry after the release');
  }
});

test("an instance's dispose returns at its own deadline while a session home's release is held", async (t) => {
  // The deadline is the close's, then a process's grace twice and its kill wait: 100 + 2 * 60 + 40 ms.
  const { harness, entered, release } = await heldHomeSession(t, 0, { requestTimeoutMs: 100, terminationGracePeriodMs: 60, terminationKillWaitMs: 40 });
  const disposing = Promise.resolve(harness.instance.dispose());
  try {
    await settleWithin(entered, 'the home release');
    assert.equal(await Promise.race([disposing.then(() => 'disposed'), delay(500, 'held')]), 'disposed');
  } finally {
    release();
    await settleWithin(disposing, 'the disposal after the release');
  }
});

test("the validated adapter's close returns at its deadline while the application's compaction observer pauses", async (t) => {
  const world = createModelCodex();
  world.warnBeforeCompaction = true;
  world.turnsRun = true;
  const harness = await createProbedCodexInstance({ session: () => world.spawn(), options: { limits: { requestTimeoutMs: 120 } } });
  t.after(() => harness.dispose());
  assert.equal(harness.adapter.resumption.kind, 'supported');
  const session = await harness.adapter.resumption.resumeSession({
    ...codexSessionInput(harness),
    binding: { conversationId: parseAgentProviderConversationId(MODEL_THREAD) },
    configuration: codexTestConfiguration('observer-paused', { approval_policy: 'codex-default' }),
  });
  assert.equal(session.operations.kind, 'supported');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const operation = Promise.resolve(session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('observer-paused'), operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID),
      expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('observer-paused'),
    onOutput: async () => { entered.resolve(); await release.promise; },
  })).catch(() => undefined);
  try {
    await settleWithin(entered.promise, 'the observer to pause');
    const close = Promise.resolve(session.close({ reason: 'other' }));
    assert.equal(await Promise.race([close.then(() => 'closed'), delay(400, 'held')]), 'closed');
  } finally {
    release.resolve();
    await settleWithin(operation, 'the operation');
  }
});
