// ------------------------------------------------------------------------------------------------
//                jointCleanup.test.ts - Close and disposal joined to one write form one group of owners
// ------------------------------------------------------------------------------------------------
// On both entry points: close and the instance's disposal both own close's interrupt (and on the registry the prompt close's stop
// handed over). While either's caller still waits, that caller receives the settlement and nothing is reported, whichever left first
// and whether it left by its own abort or a deadline return. One report per write follows only once every owner's caller has left.

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { controlsIn, INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, until, userFramesIn } from './support/realPeer.js';

type Traffic = () => Promise<readonly { out?: unknown }[]>;
const late = (reports: readonly ClaudeCodeDiagnostic[]) => reports.filter((report) => report.reasonCode === 'claude_code_abandoned_call_settled')
  .map(({ operation, outcome }) => `${operation}:${outcome}`).sort();
const lifecycle = (state: string, index: number) => ({ type: 'command_lifecycle', command_uuid: 'p', state, uuid: peerUuid(40_000 + index),
  session_id: PEER_SESSION });
const aborted = { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', session_id: PEER_SESSION,
  uuid: peerUuid(20_001), user_message_uuids: ['p'] };
const answered = async (traffic: Traffic) => (await traffic()).some((row) => String(row.out).startsWith('response:interrupt:'));

const ROWS = [
  { name: 'close\'s caller waits while disposal returns at its deadline (1 ms)', closeLeaves: false, disposeTimeoutMs: 1 },
  { name: 'close\'s caller waits while disposal returns at its deadline (1 s)', closeLeaves: false, disposeTimeoutMs: 1_000 },
  { name: 'close\'s caller leaves while disposal\'s caller waits', closeLeaves: true, disposeTimeoutMs: undefined },
  { name: 'close\'s caller leaves and disposal returns at its deadline', closeLeaves: true, disposeTimeoutMs: 1_000 },
] as const;

for (const direct of [true, false]) for (const row of ROWS) {
  const route = direct ? 'raw' : 'registry';
  test(`${route}: ${row.name}`, { timeout: 40_000 }, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, termGrace: 1_500, steps: [
      { awaitUser: 'p' }, { write: lifecycle('queued', 1) }, { awaitControl: 'interrupt' }, { pause: 2_500 }, { respond: 'interrupt' },
      { write: lifecycle('cancelled', 2) }, { pause: 300 }, { write: aborted },
    ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 8_000,
      ...(row.disposeTimeoutMs === undefined ? {} : { disposeTimeoutMs: row.disposeTimeoutMs }) } }, direct);
    const session = await peer.session();
    const reader = session.startTurn({ turnId: parseAgentTurnId('joint-cleanup'), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] })
      .outputs[Symbol.asyncIterator]();
    await reader.next();
    void (async () => { for (;;) if ((await reader.next()).done) return; })().catch(() => undefined);
    await until(async () => userFramesIn(await peer.traffic()).length === 1);
    await delay(150);
    const closeCaller = new AbortController();
    const closing = Promise.resolve(session.close({ reason: 'shutdown', signal: closeCaller.signal })).catch((error: Error) => error.name);
    await until(async () => controlsIn(await peer.traffic(), 'interrupt').length === 1);
    await delay(100);
    if (row.closeLeaves) closeCaller.abort(new DOMException('The close caller left.', 'AbortError'));
    const disposing = Promise.resolve(peer.instance.dispose());
    if (row.disposeTimeoutMs !== undefined) {
      await disposing;
      assert.equal(await answered(peer.traffic), false, 'disposal returned before Claude answered');
    }
    await closing;
    await disposing;
    await until(() => answered(peer.traffic), 8_000);
    const everyOwnerLeft = row.closeLeaves && row.disposeTimeoutMs !== undefined;
    const expected = !everyOwnerLeft ? [] : direct ? ['interrupt:answered'] : ['interrupt:answered', 'prompt:answered'];
    // Close's one report goes once Claude Code has ended.
    await until(() => late(reports).length >= expected.length, 15_000);
    await delay(1_500);
    assert.deepEqual(late(reports), expected);
  });
}
