// ------------------------------------------------------------------------------------------------
//                closeHandOver.test.ts - A write the registry's close hands to close's callers is observed exactly once
// ------------------------------------------------------------------------------------------------
// The registry's close stops a running turn or compaction with its marked reason before it calls the provider's close, so the prompt,
// `/compact` or plan setter the turn sent becomes close's. Close's caller receives only close's outcome: one that waits to the end
// observes the write's settlement, and one that leaves before close returns is owed one late report, as for close's own interrupt,
// whether Claude took the write before close or during it. A receipt that settled before close decides at the hand-over itself, before
// close's caller reaches the provider's close, so it waits for that caller. The raw driver never sees the reason: its reader or operation
// caller still receives the result, and only close's interrupt is reported.

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { config, invocation, recorded } from './support/compaction.js';
import { result } from './support/planPeer.js';
import { controlsIn, INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, until, userFramesIn } from './support/realPeer.js';

type Traffic = () => Promise<readonly { out?: unknown; recorded?: string }[]>;
const RELEASES = ['2.1.328', '2.1.332'] as const;
const late = (reports: readonly ClaudeCodeDiagnostic[]) => reports.filter((report) => report.reasonCode === 'claude_code_abandoned_call_settled')
  .map(({ operation, outcome }) => `${operation}:${outcome}`).sort();
const compactRow = (recorded(config, 'supportedCommands')[0]!.result as { name: string }[]).find((row) => row.name === 'compact')!;
const initialize = (version: string, extra: Record<string, unknown> = {}) => ({ ...INITIALIZE, response: { ...INITIALIZE.response,
  response: { ...INITIALIZE.response.response, claude_code_version: version, ...extra } } });
const lifecycle = (command: string, state: string, index: number) => ({ type: 'command_lifecycle', command_uuid: command, state,
  uuid: peerUuid(40_000 + index), session_id: PEER_SESSION });
const aborted = (prompt: string) => ({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools',
  session_id: PEER_SESSION, uuid: peerUuid(20_001), user_message_uuids: [prompt] });
const status = (permissionMode: string, index: number) => ({ type: 'system', subtype: 'status', status: null, permissionMode,
  session_id: PEER_SESSION, uuid: peerUuid(30_000 + index) });
const hook = (subtype: string, index: number) => ({ type: 'system', subtype, hook_id: 'session-start', hook_name: 'SessionStart:startup',
  hook_event: 'SessionStart', session_id: PEER_SESSION, uuid: peerUuid(50_000 + index) });
const wrote = async (traffic: Traffic, text: string) => (await traffic()).some((row) => row.recorded?.includes(text));
const answered = async (traffic: Traffic, subtype: string) => (await traffic()).some((row) => String(row.out).startsWith(`response:${subtype}:`));
const leaveClose = (caller: AbortController) => caller.abort(new DOMException('The member stopped waiting for close.', 'AbortError'));

for (const direct of [true, false]) for (const version of RELEASES) for (const leaves of [true, false]) {
  const route = direct ? 'raw' : 'registry';
  const owed = (written: string) => (leaves ? (direct ? ['interrupt:answered'] : [written, 'interrupt:answered'].sort()) : []);

  // 2.1.328 cancels a prompt still queued behind the first turn's SessionStart hook at the interrupt (sdk/interrupt.json); 2.1.332 starts it.
  test(`${route} ${version}: the prompt Claude takes during close; close's caller ${leaves ? 'leaves before close returns' : 'waits'}`,
    { timeout: 30_000 }, async (t) => {
      const reports: ClaudeCodeDiagnostic[] = [];
      const taken = version === '2.1.328' ? 'cancelled' : 'started';
      const peer = await openRealPeer(t, { responses: { initialize: [initialize(version)] }, steps: [
        { awaitUser: 'p' }, { write: lifecycle('p', 'queued', 1) }, { awaitControl: 'interrupt' }, { respond: 'interrupt' },
        { write: lifecycle('p', taken, 2) }, { pause: 1_200 }, { write: aborted('p') },
      ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 4_000 } }, direct);
      const session = await peer.session();
      const reader = session.startTurn({ turnId: parseAgentTurnId('handed-prompt'), interactionMode: 'default',
        parts: [{ type: 'text', text: 'Go.' }] }).outputs[Symbol.asyncIterator]();
      await reader.next();
      const reading = (async () => { for (;;) if ((await reader.next()).done) return 'done'; })().catch((error: Error) => error.name);
      await until(async () => userFramesIn(await peer.traffic()).length === 1);
      await delay(150);
      const caller = new AbortController();
      const closing = Promise.resolve(session.close({ reason: 'shutdown', signal: caller.signal })).then(() => 'resolved', (error: Error) => error.name);
      await until(() => wrote(peer.traffic, `"state":"${taken}"`));
      await delay(200);
      if (leaves) leaveClose(caller);
      assert.equal(await closing, leaves && !direct ? 'AbortError' : 'resolved');
      assert.equal(await reading, direct ? 'done' : 'AbortError');
      await until(() => late(reports).length >= owed('prompt:answered').length, 15_000);
      await delay(1_800);
      assert.deepEqual(late(reports), owed('prompt:answered'));
      assert.equal(controlsIn(await peer.traffic(), 'interrupt').length, 1);
    });

  // Claude took /compact while its caller waited (2.1.332 at once; 2.1.328 after the SessionStart hook, as recorded), then the session closes.
  test(`${route} ${version}: /compact Claude took before close; close's caller ${leaves ? 'leaves before close returns' : 'waits'}`,
    { timeout: 30_000 }, async (t) => {
      const reports: ClaudeCodeDiagnostic[] = [];
      const before = version === '2.1.328' ? [{ write: hook('hook_started', 1) }, { write: hook('hook_response', 2) }] : [];
      const peer = await openRealPeer(t, { responses: { initialize: [initialize(version, { commands: [compactRow] })] }, steps: [
        { awaitUser: 'c' }, ...before, { write: lifecycle('c', 'queued', 3) }, { write: lifecycle('c', 'started', 4) },
        { write: { type: 'system', subtype: 'status', status: 'compacting', session_id: PEER_SESSION, uuid: peerUuid(31_000) } },
        { awaitControl: 'interrupt' }, { respond: 'interrupt' }, { pause: 1_200 }, { write: result('c', 1) },
      ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 4_000 } }, direct);
      const session = await peer.session();
      if (session.operations.kind !== 'supported') return assert.fail('compaction is offered');
      const revision = (await session.operations.listOperations()).operations[0]!.revision;
      let started = false;
      const compacting = Promise.resolve(session.operations.invokeOperation({ ...invocation('handed-compact', revision),
        onOutput: (output) => { if (output.kind === 'event' && output.event.type === 'item.started') started = true; } }))
        .then(({ status: ran }) => ran, (error: Error) => error.name);
      await until(() => started);
      await delay(100);
      const caller = new AbortController();
      const closing = Promise.resolve(session.close({ reason: 'shutdown', signal: caller.signal })).then(() => 'resolved', (error: Error) => error.name);
      await until(() => answered(peer.traffic, 'interrupt'));
      await delay(200);
      if (leaves) leaveClose(caller);
      assert.equal(await closing, leaves && !direct ? 'AbortError' : 'resolved');
      if (!direct) assert.equal(await compacting, 'accepted');
      else assert.notEqual(await compacting, 'AbortError');
      await until(() => late(reports).length >= owed('compact:answered').length, 15_000);
      await delay(1_800);
      assert.deepEqual(late(reports), owed('compact:answered'));
    });
}

// The plan setter Claude answered before close, its plan report withheld: the receipt settled while the turn's reader waited for entry,
// so the reader's hand-over decides it before close's caller reaches the provider's close. Nothing reached Claude to interrupt.
for (const direct of [true, false]) for (const leaves of [true, false]) {
  const route = direct ? 'raw' : 'registry';
  test(`${route}: a plan setter Claude answered before close; close's caller ${leaves ? 'leaves before close returns' : 'waits'}`,
    { timeout: 30_000 }, async (t) => {
      const reports: ClaudeCodeDiagnostic[] = [];
      const peer = await openRealPeer(t, { responses: { initialize: [initialize('2.1.328')] }, steps: [
        { awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' },
        { awaitControl: 'set_permission_mode' }, { pause: 1_000 }, { respond: 'set_permission_mode' }, { write: status('default', 1) },
      ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 4_000 } }, direct);
      const session = await peer.session();
      const reader = session.startTurn({ turnId: parseAgentTurnId('handed-setter'), interactionMode: 'plan',
        parts: [{ type: 'text', text: 'Plan.' }] }).outputs[Symbol.asyncIterator]();
      const pulled = reader.next().then((next) => (next.done ? 'done' : 'output'), (error: Error) => error.name);
      await until(() => answered(peer.traffic, 'set_permission_mode'));
      await delay(150);
      const caller = new AbortController();
      const closing = Promise.resolve(session.close({ reason: 'shutdown', signal: caller.signal })).then(() => 'resolved', (error: Error) => error.name);
      await until(async () => controlsIn(await peer.traffic(), 'set_permission_mode').length === 2);
      await delay(200);
      if (leaves) leaveClose(caller);
      assert.equal(await closing, leaves && !direct ? 'AbortError' : 'resolved');
      await pulled;
      await delay(1_500);
      assert.deepEqual(late(reports).filter((entry) => entry.startsWith('mode_plan:')), leaves && !direct ? ['mode_plan:answered'] : []);
      assert.equal(userFramesIn(await peer.traffic()).length, 0, 'the plan turn sent no prompt');
    });
}
