// ------------------------------------------------------------------------------------------------
//                ownDepartures.test.ts - A caller who left on its own keeps its one report whatever close follows
// ------------------------------------------------------------------------------------------------
// On both entry points and both releases: a turn reader that returned before Claude took its prompt, and a compaction caller that left
// with its own reason before Claude took `/compact`, are each owed one late report. No close takes that receipt: not the registry's own
// close after a returned reader, nor an application close whose caller stays or leaves. Close's interrupt is close's own write,
// reported once only when every close caller leaves, including a caller who joined the registry's own close.

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { config, invocation, recorded } from './support/compaction.js';
import { result } from './support/planPeer.js';
import { INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, until, userFramesIn } from './support/realPeer.js';

type Peer = Awaited<ReturnType<typeof openRealPeer>>;
const RELEASES = ['2.1.328', '2.1.332'] as const;
const late = (reports: readonly ClaudeCodeDiagnostic[]) => reports.filter((report) => report.reasonCode === 'claude_code_abandoned_call_settled')
  .map(({ operation, outcome }) => `${operation}:${outcome}`).sort();
const compactRow = (recorded(config, 'supportedCommands')[0]!.result as { name: string }[]).find((row) => row.name === 'compact')!;
const initialize = (version: string, extra: Record<string, unknown> = {}) => ({ ...INITIALIZE, response: { ...INITIALIZE.response,
  response: { ...INITIALIZE.response.response, claude_code_version: version, ...extra } } });
const lifecycle = (state: string, index: number) => ({ type: 'command_lifecycle', command_uuid: 'p', state, uuid: peerUuid(40_000 + index),
  session_id: PEER_SESSION });
const aborted = { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', session_id: PEER_SESSION,
  uuid: peerUuid(20_001), user_message_uuids: ['p'] };
const compacting = { type: 'system', subtype: 'status', status: 'compacting', session_id: PEER_SESSION, uuid: peerUuid(31_000) };
const settled = (work: unknown) => Promise.resolve(work).then(() => 'returned', (error: Error) => error.name);
const leaveClose = (caller: AbortController) => caller.abort(new DOMException('The member stopped waiting for close.', 'AbortError'));
const interruptAnswered = async (peer: Peer) => (await peer.traffic()).some((row) => String(row.out).startsWith('response:interrupt:'));

/** Closes with a caller that stays to the end or leaves after Claude answered close's interrupt; `absent` makes no application close. */
async function closeAs(peer: Peer, session: Awaited<ReturnType<Peer['session']>>, closer: 'absent' | 'stays' | 'leaves') {
  const caller = new AbortController();
  const closing = closer === 'absent' ? undefined : settled(session.close({ reason: 'shutdown', signal: caller.signal }));
  await until(() => interruptAnswered(peer));
  await delay(200);
  if (closer === 'leaves') leaveClose(caller);
  return closing;
}

for (const direct of [true, false]) for (const version of RELEASES) {
  const route = direct ? 'raw' : 'registry';

  // 2.1.328 cancels the queued prompt at the interrupt (sdk/interrupt.json); 2.1.332 starts it. On the registry the returned reader
  // makes the runtime close the session itself; an application close joins that close.
  for (const closer of ['absent', 'stays', 'leaves'] as const) {
    test(`${route} ${version}: a reader returned before Claude took its prompt, an application close ${closer}`, { timeout: 30_000 }, async (t) => {
      const reports: ClaudeCodeDiagnostic[] = [];
      const peer = await openRealPeer(t, { responses: { initialize: [initialize(version)] }, termGrace: 1_500, steps: [
        { awaitUser: 'p' }, { write: lifecycle('queued', 1) }, { awaitControl: 'interrupt' }, { pause: 300 }, { respond: 'interrupt' },
        { write: lifecycle(version === '2.1.328' ? 'cancelled' : 'started', 2) }, { pause: 800 }, { write: aborted },
      ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 4_000 } }, direct);
      const session = await peer.session();
      const reader = session.startTurn({ turnId: parseAgentTurnId('own-departure'), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] })
        .outputs[Symbol.asyncIterator]();
      await reader.next();
      await until(async () => userFramesIn(await peer.traffic()).length === 1);
      await delay(150);
      await reader.return!();
      const closed = await closeAs(peer, session, closer);
      if (closed) assert.equal(closed, closer === 'leaves' && !direct ? 'AbortError' : 'returned');
      const expected = closer === 'leaves' ? ['interrupt:answered', 'prompt:answered'] : ['prompt:answered'];
      await until(() => late(reports).length >= expected.length, 15_000);
      await delay(2_500);
      assert.deepEqual(late(reports), expected);
    });
  }

  for (const closer of ['stays', 'leaves'] as const) {
    test(`${route} ${version}: a compaction caller left on its own before Claude took /compact, close's caller ${closer}`, { timeout: 30_000 }, async (t) => {
      const reports: ClaudeCodeDiagnostic[] = [];
      const peer = await openRealPeer(t, { responses: { initialize: [initialize(version, { commands: [compactRow] })] }, steps: [
        { awaitUser: 'p' }, { awaitControl: 'interrupt' }, { pause: 600 }, { respond: 'interrupt' },
        { write: { type: 'command_lifecycle', state: 'started', command_uuid: 'p' } }, { write: compacting }, { pause: 600 }, { write: result('p', 1) },
      ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 4_000 } }, direct);
      const session = await peer.session();
      if (session.operations.kind !== 'supported') return assert.fail('compaction is offered');
      const revision = (await session.operations.listOperations()).operations[0]!.revision;
      const caller = new AbortController();
      const operation = session.operations.invokeOperation({ ...invocation('own-compact', revision), onOutput: () => undefined, signal: caller.signal });
      await until(async () => userFramesIn(await peer.traffic()).length === 1);
      await delay(100);
      caller.abort(new DOMException('The member left.', 'AbortError'));
      assert.equal((await operation).status, 'accepted');
      assert.equal(await closeAs(peer, session, closer), closer === 'leaves' && !direct ? 'AbortError' : 'returned');
      const expected = closer === 'leaves' ? ['compact:answered', 'interrupt:answered'] : ['compact:answered'];
      await until(() => late(reports).length >= expected.length, 15_000);
      await delay(2_000);
      assert.deepEqual(late(reports), expected);
    });
  }
}
