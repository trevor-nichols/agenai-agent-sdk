// ------------------------------------------------------------------------------------------------
//                modeReceipts.test.ts - A mode write's receipt settles only by Claude Code's answer or its end (checklist 7)
// ------------------------------------------------------------------------------------------------
// A native report updates the mode even while the setter is owed. Only its matched SDK reply acknowledges it.
// If Claude Code exits without a reply, the write is unconfirmed. Close leaves an undecided restore owed.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { claudeCodeReadsMode, claudeCodeSetsMode } from '../src/node/permissionModes.js';
import { isNativeRecord } from '../src/node/sdk/contracts.js';
import { createClaudeCodeModes, type ClaudeCodeModeAnswer } from '../src/node/session/modes.js';
import { loadClaudeCodeFixture } from '../src/testing/fixtures.js';
import { launched, outcome, result, select, type Opened } from './support/planPeer.js';
import { controlsIn, drain, openRealPeer, PEER_SESSION, type ScriptedClaudeCodePeerStep } from './support/realPeer.js';

const CHOICES = ['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk', 'manual', 'plan'];
const GRACE_MS = 200;
const settled = () => new Promise((resolve) => setImmediate(resolve));
const refusal = () => Object.assign(new Error('Claude refused the mode'), { errorClass: 'control_request_failed' });
const lost = () => new Error('Synthetic error: the query closed before its reply arrived');

const recording = loadClaudeCodeFixture('config');
const init = recording.events.flatMap((event) => event.kind === 'message' && isNativeRecord(event.message)
  && event.message.type === 'system' && event.message.subtype === 'init' ? [event.message] : [])[0]!;
assert.ok(Array.isArray(init.user_message_uuids));
const [prompt] = init.user_message_uuids;
assert.equal(typeof prompt, 'string');
const start = (session: Opened, id: string) => session.startTurn({
  turnId: parseAgentTurnId(id), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }],
}).outputs[Symbol.asyncIterator]();

for (const end of ['no init', 'init then exit', 'init then reply'] as const) {
  test(`a permission-mode retry requires its own reply: ${end}`, { timeout: 30_000 }, async (t) => {
    assert.equal(init.permissionMode, 'acceptEdits');
    const steps: ScriptedClaudeCodePeerStep[] = [
      { respond: 'set_permission_mode' }, { awaitUser: prompt },
      { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' },
    ];
    if (end !== 'no init') steps.push({ write: { ...init, session_id: PEER_SESSION } });
    if (end === 'init then reply') {
      steps.push({ write: result(prompt, 1) }, { awaitUser: 'next-prompt' },
        { respond: 'set_permission_mode' }, { write: result('next-prompt', 2) });
    } else {
      // The trailing response step tells the peer to hold this request explicitly.
      steps.push({ exit: 0 }, { respond: 'set_permission_mode' });
    }
    const peer = await openRealPeer(t, { responses: { initialize: [launched('acceptEdits')] }, steps }, {}, true);
    const session = await peer.session();
    assert.equal((await select(session, 'acceptEdits')).status, 'completed');

    const reader = start(session, 'concurrent-selection');
    const { value: first } = await reader.next();
    assert.equal(first?.kind === 'event' && first.event.type, 'turn.started');
    let status: string | undefined;
    const retry = select(session, 'acceptEdits').then((receipt) => { status = receipt.status; return receipt.status; });
    const events = await drain(reader);
    const traffic = await peer.traffic();
    assert.deepEqual(controlsIn(traffic, 'set_permission_mode').map((request) => request.mode), ['acceptEdits', 'acceptEdits']);
    assert.deepEqual(traffic.filter(({ out }) => String(out).startsWith('response:set_permission_mode:')).map(({ out }) => out),
      ['response:set_permission_mode:0']);
    if (end === 'init then reply') {
      assert.equal(outcome(events), 'completed');
      assert.equal(status, undefined, 'the processed init leaves the retry pending until its own reply');
      assert.equal(outcome(await drain(start(session, 'release-mode-reply'))), 'completed');
      assert.equal(await retry, 'completed');
    } else {
      assert.equal(outcome(events), 'failed');
      assert.equal(await retry, 'accepted', 'the unanswered write is unconfirmed at exit');
    }
  });
}

function controller() {
  const state = { closing: false, shown: 'default', reports: [] as ClaudeCodeModeAnswer[] };
  const exited = Promise.withResolvers<void>();
  const pending: PromiseWithResolvers<void>[] = [];
  const modes = createClaudeCodeModes({
    write: () => {
      const reply = Promise.withResolvers<void>();
      pending.push(reply);
      return reply.promise;
    },
    writable: () => true, closing: () => state.closing, graceMs: () => GRACE_MS, changed: (mode) => { state.shown = mode; },
    readable: (mode) => claudeCodeReadsMode(mode, CHOICES), restorable: (mode) => claudeCodeSetsMode(mode, CHOICES), unreadable: () => undefined,
    settledAfterClose: (answer) => { state.reports.push(answer); }, exited: () => exited.promise,
  });
  modes.start('default');
  return { modes, state, reply: () => pending.shift()!, exit: () => {
    exited.resolve();
    for (const reply of pending.splice(0)) reply.reject(lost());
  } };
}

test('a write without a matched reply is unconfirmed at exit, never Claude\'s refusal, even if the mode was shown', async () => {
  const lostWrite = controller();
  const outcome = lostWrite.modes.select('acceptEdits');
  lostWrite.modes.reported('acceptEdits');
  assert.equal(lostWrite.state.shown, 'acceptEdits');
  lostWrite.exit();
  assert.equal(await outcome, 'unconfirmed');
  const refused = controller();
  const answered = refused.modes.select('acceptEdits');
  refused.reply().reject(refusal());
  assert.equal(await answered, 'refused');
});

test('once close began, a restore without a matched reply stays owed until Claude Code exits', { timeout: 10_000 }, async () => {
  const claude = controller();
  const turn = {};
  const planned = claude.modes.plan(turn);
  claude.reply().resolve();
  claude.modes.reported('plan');
  assert.equal(await planned, 'accepted');
  claude.state.closing = true;
  const closed = claude.modes.close(true);
  await settled();
  claude.modes.reported('default');
  assert.deepEqual(await closed, ['unanswered'], 'close reports the mode not restored');
  await new Promise((resolve) => setTimeout(resolve, GRACE_MS * 3));
  assert.deepEqual(claude.state.reports, [], 'the observed mode and expired grace leave the receipt open');
  claude.exit();
  await settled();
  assert.deepEqual(claude.state.reports, ['unconfirmed'], 'Claude Code\'s end settles it');
});
