// ------------------------------------------------------------------------------------------------
//                closeOutcome.test.ts - Close's own writes owe a caller who left one report of close's outcome
// ------------------------------------------------------------------------------------------------
// On both entry points and both releases: a plan turn's reader returns before Claude took its prompt, and close (on the registry, the
// runtime's own close, which an application close joins) takes the interrupt that return sent. Claude then ends the turn with its
// result, and the turn's restore goes out; Claude withholds its answers to the interrupt and the restore. Close's caller leaves before
// Claude settles either. Exactly one report of close's outcome follows once Claude Code ended, whichever settled first: on the restore
// Claude refused if it did, otherwise on the last to settle (09:37). The prompt keeps its own report, the returned reader's.

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { accepted, refused, result } from './support/planPeer.js';
import { controlsIn, INITIALIZE, openRealPeer, until, userFramesIn } from './support/realPeer.js';

const RELEASES = ['2.1.328', '2.1.332'] as const;
const REPORTS = new Set(['claude_code_abandoned_call_settled', 'claude_code_mode_restored_after_close',
  'claude_code_mode_restore_refused_after_close', 'claude_code_mode_restore_ended_unconfirmed']);
const initialize = (version: string) => ({ ...INITIALIZE, response: { ...INITIALIZE.response,
  response: { ...INITIALIZE.response.response, claude_code_version: version } } });
const interruptThenRestore = [{ pause: 300 }, { respond: 'interrupt' }, { pause: 300 }, { respond: 'set_permission_mode' }];
const restoreThenInterrupt = [{ pause: 300 }, { respond: 'set_permission_mode' }, { pause: 300 }, { respond: 'interrupt' }];

const ORDERS = {
  'the interrupt settles, then the restore': { steps: interruptThenRestore, refuse: false, carrier: ['mode_restore', 'answered'] },
  'the restore settles, then the interrupt': { steps: restoreThenInterrupt, refuse: false, carrier: ['interrupt', 'answered'] },
  'Claude refuses the restore, then the interrupt settles': { steps: restoreThenInterrupt, refuse: true, carrier: ['mode_restore', 'refused'] },
} as const;

for (const direct of [true, false]) for (const version of RELEASES) for (const [order, { steps, refuse, carrier }] of Object.entries(ORDERS)) {
  const route = direct ? 'raw' : 'registry';
  test(`${route} ${version}: close's caller left; ${order}`, { timeout: 30_000 }, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    // Claude's result comes 300 ms after the returned reader's interrupt, once close has begun and taken that interrupt.
    const peer = await openRealPeer(t, {
      responses: { initialize: [initialize(version)], set_permission_mode: [accepted(0), refuse ? refused(1) : accepted(1)] },
      termGrace: 1_500, steps: [
        { awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' }, { awaitUser: 'p' },
        { awaitControl: 'interrupt' }, { pause: 300 }, { write: result('p', 1) }, { awaitControl: 'set_permission_mode' }, ...steps,
      ],
    }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 4_000 } }, direct);
    const session = await peer.session();
    const reader = session.startTurn({ turnId: parseAgentTurnId('close-outcome'), interactionMode: 'plan', parts: [{ type: 'text', text: 'Plan.' }] })
      .outputs[Symbol.asyncIterator]();
    await reader.next();
    await until(async () => userFramesIn(await peer.traffic()).length === 1);
    await delay(150);
    await reader.return!();
    await until(async () => controlsIn(await peer.traffic(), 'interrupt').length === 1);
    const closeCaller = new AbortController();
    const closing = Promise.resolve(session.close({ reason: 'shutdown', signal: closeCaller.signal })).then(() => 'returned', (error: Error) => error.name);
    await until(async () => controlsIn(await peer.traffic(), 'set_permission_mode').length === 2);
    closeCaller.abort(new DOMException('The close caller left.', 'AbortError'));
    assert.equal(await closing, direct ? 'returned' : 'AbortError');
    const late = (close: boolean) => reports.filter((entry) => REPORTS.has(entry.reasonCode)
      && ['interrupt', 'mode_restore'].includes(entry.operation ?? '') === close).map(({ operation, outcome }) => [operation, outcome === 'accepted' ? 'answered' : outcome]);
    await until(() => late(true).length > 0, 15_000);
    await delay(1_500);
    assert.deepEqual(late(true), [carrier]);
    assert.deepEqual(late(false), [['prompt', 'answered']]);
    assert.deepEqual(controlsIn(await peer.traffic(), 'set_permission_mode').map((request) => request.mode), ['plan', 'default']);
  });
}
