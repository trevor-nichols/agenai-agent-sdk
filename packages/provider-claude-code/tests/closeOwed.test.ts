// ------------------------------------------------------------------------------------------------
//                closeOwed.test.ts - Close-owned work settling after close or dispose returned `owed` is reported once
// ------------------------------------------------------------------------------------------------
// A close or dispose caller told `owed` at its deadline has received what settled by then, and nothing more. Close's interrupt, and on
// the registry the prompt its stop handed to close, may still settle during Claude Code's shutdown grace: each such settlement is
// reported once. What settled before the deadline result is never reported. A plan restore close sent is reported once too, with the
// mode controller's own outcome.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { temporaryDirectory } from './support/harness.js';
import { controlsIn, INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, until, userFramesIn } from './support/realPeer.js';

type Peer = Awaited<ReturnType<typeof openRealPeer>>;
const RELEASES = ['2.1.328', '2.1.332'] as const;
const late = (reports: readonly ClaudeCodeDiagnostic[]) => reports.filter((report) => report.reasonCode === 'claude_code_abandoned_call_settled')
  .map(({ operation, outcome }) => `${operation}:${outcome}`).sort();
const initialize = (version: string) => ({ ...INITIALIZE, response: { ...INITIALIZE.response,
  response: { ...INITIALIZE.response.response, claude_code_version: version } } });
const lifecycle = (state: string, index: number) => ({ type: 'command_lifecycle', command_uuid: 'p', state, uuid: peerUuid(40_000 + index),
  session_id: PEER_SESSION });
const aborted = { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', session_id: PEER_SESSION,
  uuid: peerUuid(20_001), user_message_uuids: ['p'] };
const status = (permissionMode: string, index: number) => ({ type: 'system', subtype: 'status', status: null, permissionMode,
  session_id: PEER_SESSION, uuid: peerUuid(30_000 + index) });
const settled = (work: unknown) => Promise.resolve(work).then((value) => value ?? 'resolved', (error: Error) => error.name);
const interruptAnswered = async (peer: Peer) => (await peer.traffic()).some((row) => String(row.out).startsWith('response:interrupt:'));
const owedResult = (direct: boolean, value: unknown) => (direct ? assert.deepEqual(value, { cleanup: 'owed' })
  : assert.equal((value as { kind?: string }).kind, 'cleanup_owed'));

async function readingTurn(peer: Peer) {
  const session = await peer.session();
  const reader = session.startTurn({ turnId: parseAgentTurnId('close-owed'), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] })
    .outputs[Symbol.asyncIterator]();
  await reader.next();
  const reading = (async () => { for (;;) if ((await reader.next()).done) return 'done'; })().catch((error: Error) => error.name);
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  await delay(150);
  return { session, reading };
}

for (const direct of [true, false]) {
  const route = direct ? 'raw' : 'registry';

  // 2.1.328 cancels the queued prompt at the interrupt (sdk/interrupt.json); 2.1.332 starts it. Claude withholds both into its shutdown grace.
  for (const version of RELEASES) {
    test(`${route} ${version}: close's interrupt and the prompt settling after close returned owed are reported once`, { timeout: 30_000 }, async (t) => {
      const reports: ClaudeCodeDiagnostic[] = [];
      const peer = await openRealPeer(t, { responses: { initialize: [initialize(version)] }, termGrace: 6_000, steps: [
        { awaitUser: 'p' }, { write: lifecycle('queued', 1) }, { awaitControl: 'interrupt' }, { pause: 2_500 }, { respond: 'interrupt' },
        { write: lifecycle(version === '2.1.328' ? 'cancelled' : 'started', 2) }, { pause: 300 }, { write: aborted },
      ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 1_500 } }, direct);
      const { session, reading } = await readingTurn(peer);
      owedResult(direct, await settled(session.close({ reason: 'shutdown', signal: new AbortController().signal })));
      assert.deepEqual(late(reports), []);
      const expected = direct ? ['interrupt:answered'] : ['interrupt:answered', 'prompt:answered'];
      await until(() => late(reports).length >= expected.length, 8_000);
      await delay(1_000);
      assert.deepEqual(late(reports), expected);
      assert.equal(await reading, direct ? 'done' : 'AbortError');
      assert.equal(controlsIn(await peer.traffic(), 'interrupt').length, 1);
    });
  }

  test(`${route}: what settled before close returned owed is never reported`, { timeout: 30_000 }, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, termGrace: 6_000, steps: [
      { awaitUser: 'p' }, { write: lifecycle('queued', 1) }, { awaitControl: 'interrupt' }, { respond: 'interrupt' },
      { write: lifecycle('cancelled', 2) }, { pause: 2_500 }, { write: aborted },
    ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 1_500 } }, direct);
    const { session, reading } = await readingTurn(peer);
    owedResult(direct, await settled(session.close({ reason: 'shutdown', signal: new AbortController().signal })));
    assert.equal(await interruptAnswered(peer), true);
    assert.equal(await reading, direct ? 'done' : 'AbortError');
    await delay(1_500);
    assert.deepEqual(late(reports), []);
  });

  // The plan setter Claude answered before close, nothing yet reached Claude to interrupt: close's mode controller sends the restore.
  test(`${route}: a restore close sent, answered after close returned owed, is reported once with its own outcome`, { timeout: 30_000 }, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, termGrace: 6_000, steps: [
      { awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' },
      { awaitControl: 'set_permission_mode' }, { pause: 2_500 }, { respond: 'set_permission_mode' }, { write: status('default', 1) },
    ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 600 } }, direct);
    const session = await peer.session();
    const reader = session.startTurn({ turnId: parseAgentTurnId('close-owed-plan'), interactionMode: 'plan', parts: [{ type: 'text', text: 'Plan.' }] })
      .outputs[Symbol.asyncIterator]();
    const pulled = reader.next().then(() => 'pulled', (error: Error) => error.name);
    await until(async () => (await peer.traffic()).some((row) => String(row.out).startsWith('response:set_permission_mode:')));
    await delay(150);
    owedResult(direct, await settled(session.close({ reason: 'shutdown', signal: new AbortController().signal })));
    await pulled;
    const restores = () => reports.filter((entry) => entry.operation === 'mode_restore').map((entry) => entry.reasonCode);
    await until(() => restores().length > 0, 8_000);
    await delay(1_000);
    assert.deepEqual(restores(), ['claude_code_mode_restored_after_close']);
    assert.equal(controlsIn(await peer.traffic(), 'set_permission_mode').length, 2);
  });

  // No registry close stops the turn: the reader still reading observes its prompt, and only close's interrupt is disposal's to report.
  test(`${route}: close's interrupt settling after dispose returned owed is reported once`, { timeout: 30_000 }, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    // Close emits its report only after the peer exits. Release the answer as soon as disposal has returned owed.
    const disposed = join(await temporaryDirectory(t), 'disposed');
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, termGrace: 6_000, steps: [
      { awaitUser: 'p' }, { write: lifecycle('queued', 1) }, { awaitControl: 'interrupt' }, { awaitPath: disposed }, { respond: 'interrupt' },
      { write: lifecycle('cancelled', 2) }, { pause: 300 }, { write: aborted },
    ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 4_000, disposeTimeoutMs: 1_000 } }, direct);
    const { reading } = await readingTurn(peer);
    owedResult(direct, await settled(peer.instance.dispose()));
    assert.deepEqual(late(reports), []);
    assert.equal(await interruptAnswered(peer), false);
    await writeFile(disposed, '');
    await until(() => late(reports).length > 0, 8_000);
    await delay(1_000);
    assert.deepEqual(late(reports), ['interrupt:answered']);
    assert.equal(await reading, 'done');
  });
}
