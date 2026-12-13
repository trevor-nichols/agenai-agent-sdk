// ------------------------------------------------------------------------------------------------
//                closeReceipts.test.ts - The close's deadline leaves a receipt open: Codex's later answer settles the restore and is reported, and an unconfirmed interrupt stays owed - Dependencies: client, settingsRestore, movedSession
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import { CodexAppServerClient } from '../src/node/client.js';
import type { CodexSettingsOutcome } from '../src/node/session/nativeSettings.js';
import { createCodexSessionOwner } from '../src/node/session/sessionOwner.js';
import { restoreCodexSessionSettings, type CodexRestoreReceipt } from '../src/node/session/settingsRestore.js';
import { createScriptedCodexAppServerTransport } from '../src/node/transport.js';
import type { CodexNativeSessionResources } from '../src/node/turn/contracts.js';
import { movedSession, notRestored, writesAfter } from './support/movedSession.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';

for (const reply of ['refused', 'accepted'] as const) {
  test(`the restore takes Codex's ${reply} answer after the close's deadline, during the shutdown grace`, async () => {
    const base = createScriptedCodexAppServerTransport();
    const releaseShutdown = Promise.withResolvers<void>();
    const shutdown = Promise.withResolvers<void>();
    const client = new CodexAppServerClient({ transport: {
      ...base, async close() { shutdown.resolve(); await releaseShutdown.promise; await base.close(); },
    } });
    const settlements: CodexSettingsOutcome[] = [];
    const resources = { client, threadId: 'receipt-thread', observations: { owner: createCodexSessionOwner(), settings: {
      async restoration() {
        return { params: { approvalPolicy: 'on-request' }, unrestorable: [], settle: (outcome: CodexSettingsOutcome) => settlements.push(outcome) };
      },
      collaboration: { keepsPlan: () => false },
    } } } as unknown as CodexNativeSessionResources;
    const deadline = new AbortController();
    let receipt: CodexRestoreReceipt | undefined;
    const seal = client.sealForClose(async () => { receipt = await restoreCodexSessionSettings(resources, deadline.signal); });
    try {
      await waitUntil(() => base.sentMessages.length === 1, 'the restore on the wire');
      deadline.abort(new Error('deadline'));
      await settleWithin(seal, 'the seal without the answer');
      assert.equal(receipt?.state(), 'unconfirmed');
      const closing = client.close();
      try {
        await shutdown.promise;
        const request = base.sentMessages[0]!;
        assert.ok('id' in request);
        base.push(reply === 'refused' ? { id: request.id, error: { code: -32600, message: 'refused' } } : { id: request.id, result: {} });
        assert.equal(await settleWithin(receipt!.settled, "Codex's answer"), reply === 'accepted' ? 'restored' : 'not_restored');
        assert.deepEqual({ settlements, state: receipt!.state() }, { settlements: [reply], state: reply === 'accepted' ? 'restored' : 'not_restored' });
      } finally {
        releaseShutdown.resolve();
        await closing;
      }
    } finally {
      releaseShutdown.resolve();
      await client.close();
    }
  });
}

test("a close reports a restore Codex had not answered by its deadline as unconfirmed and owed, then Codex's later acceptance", async (t) => {
  const { session, world, harness, reasons } = await movedSession(t, 180);
  world.processes[0]!.codex.ignoreShutdown();
  world.hold = (frame) => frame.method === 'thread/settings/update';
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  await settleWithin(world.holding.promise, 'the restore write');
  const outcome = await settleWithin(closing, "the close's deadline");
  assert.deepEqual({ kind: outcome?.kind, receipt: outcome?.owed.includes('codex session close: settings restore receipt'), reasons: [...reasons] },
    { kind: 'cleanup_owed', receipt: true, reasons: ['codex_settings_restore_unconfirmed'] });
  await waitUntil(() => world.processes[0]!.inputEnded, 'the shutdown grace');
  try {
    world.held.shift()!.release('accepted');
    await waitUntil(() => reasons.includes('codex_settings_restored'), "the report of Codex's later answer");
    assert.deepEqual({ approval: world.thread().approval, notRestored: notRestored(reasons) }, { approval: 'on-request', notRestored: 0 });
  } finally {
    world.processes[0]!.codex.exit(0);
    await settleWithin(Promise.resolve(harness.instance.dispose()), 'the disposal');
  }
});

test("an interrupt the caller aborted after it was written, which Codex then refused, leaves the close's own interrupt owed", async (t) => {
  const { session, world, turn, reasons } = await movedSession(t, 240);
  world.turnsRun = true;
  const running = turn('owed-after-abort').catch(() => undefined);
  await waitUntil(() => world.running() !== null, 'the native turn');
  world.hold = (frame) => frame.method === 'turn/interrupt';
  const cutoff = world.log.length;
  const abort = new AbortController();
  assert.equal(session.interruption.kind, 'supported');
  const interruption = session.interruption.interruptTurn({ turnId: parseAgentTurnId('owed-after-abort'), reason: 'user_requested', signal: abort.signal });
  await world.holding.promise;
  abort.abort();
  await interruption;
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  world.held.shift()!.release('refused');
  world.hold = () => false;
  await settleWithin(closing, 'the close');
  await settleWithin(running, 'the turn');
  assert.deepEqual({
    interrupts: writesAfter(world, cutoff).filter(([method]) => method === 'turn/interrupt').length,
    approval: world.thread().approval, notRestored: notRestored(reasons),
  }, { interrupts: 2, approval: 'on-request', notRestored: 0 });
});
