// ------------------------------------------------------------------------------------------------
//                departureMoment.test.ts - Whether a departed caller's write is close's or disposal's is decided as it leaves
// ------------------------------------------------------------------------------------------------
// On both entry points: an application interrupt, a sign-out or an opening's mode selection whose caller left on its own before any
// close or disposal joined it keeps its one late report, whatever close or disposal follows, the registry's own close after a returned
// reader included. One that close or disposal joined while its caller still waited is theirs: nothing is reported while a close caller
// waits, and one report follows once every close caller leaves. Nothing is reported twice.

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { parseAgentConfigurationRevisionId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { createAuthenticationFixture } from './support/authenticationFixture.js';
import { openDriverInstance, openTestInstance } from './support/harness.js';
import { controlsIn, INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, until, userFramesIn } from './support/realPeer.js';

type Peer = Awaited<ReturnType<typeof openRealPeer>>;
const late = (reports: readonly ClaudeCodeDiagnostic[]) => reports.filter((report) => report.reasonCode === 'claude_code_abandoned_call_settled')
  .map(({ operation, outcome }) => `${operation}:${outcome}`).sort();
const started = { type: 'command_lifecycle', command_uuid: 'p', state: 'started', uuid: peerUuid(40_001), session_id: PEER_SESSION };
const aborted = { type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', session_id: PEER_SESSION,
  uuid: peerUuid(20_001), user_message_uuids: ['p'] };
const settled = (work: unknown) => Promise.resolve(work).then(() => 'returned', (error: Error) => error.name);
const leave = (caller: AbortController, why: string) => caller.abort(new DOMException(why, 'AbortError'));
const interruptAnswered = async (peer: Peer) => (await peer.traffic()).some((row) => String(row.out).startsWith('response:interrupt:'));

const ORDERS = {
  'the interrupt caller left, then close stays': ['interrupt:answered'],
  'the interrupt caller left, then close leaves': ['interrupt:answered'],
  'close joined, then the interrupt caller left, close stays': [],
  'close joined, then the interrupt caller left, close leaves': ['interrupt:answered'],
  'the interrupt caller left, then the reader returned': ['interrupt:answered'],
} as const;

for (const direct of [true, false]) for (const [order, expected] of Object.entries(ORDERS)) {
  const route = direct ? 'raw' : 'registry';
  test(`${route}: ${order}`, { timeout: 30_000 }, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, termGrace: 1_500, steps: [
      { awaitUser: 'p' }, { write: started }, { awaitControl: 'interrupt' }, { pause: 1_200 }, { respond: 'interrupt' }, { pause: 300 }, { write: aborted },
    ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 4_000 } }, direct);
    const session = await peer.session();
    if (session.interruption.kind !== 'supported') return assert.fail('interruption is supported');
    const turnId = parseAgentTurnId('departure-moment');
    const reader = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] }).outputs[Symbol.asyncIterator]();
    await reader.next();
    await until(async () => userFramesIn(await peer.traffic()).length === 1);
    await delay(200);
    const returns = order.endsWith('reader returned');
    if (!returns) void (async () => { for (;;) if ((await reader.next()).done) return; })().catch(() => undefined);
    const interruptCaller = new AbortController();
    const interrupting = session.interruption.interruptTurn({ turnId, reason: 'user_requested', signal: interruptCaller.signal });
    await until(async () => controlsIn(await peer.traffic(), 'interrupt').length === 1);
    await delay(100);
    const closeCaller = new AbortController();
    const closing = order.startsWith('close joined') ? settled(session.close({ reason: 'shutdown', signal: closeCaller.signal })) : undefined;
    if (closing) await delay(150);
    leave(interruptCaller, 'The interrupt caller left.');
    assert.equal((await interrupting).status, 'accepted');
    await delay(100);
    if (returns) await reader.return!();
    const later = closing || returns ? closing : settled(session.close({ reason: 'shutdown', signal: closeCaller.signal }));
    if (order.endsWith('close leaves')) {
      await delay(200);
      leave(closeCaller, 'The close caller left.');
    }
    if (later) assert.equal(await later, order.endsWith('close leaves') && !direct ? 'AbortError' : 'returned');
    await until(() => interruptAnswered(peer), 8_000);
    await until(() => late(reports).length >= expected.length, 15_000);
    await delay(2_000);
    assert.deepEqual(late(reports), expected);
    assert.equal(controlsIn(await peer.traffic(), 'interrupt').length, 1);
  });
}

for (const direct of [true, false]) for (const caller of ['left before disposal', 'still waiting as disposal began'] as const) {
  const route = direct ? 'raw' : 'registry';
  test(`${route}: a sign-out caller ${caller}`, { timeout: 30_000 }, async (t) => {
    const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription', logout: 'hang' } });
    const reports: ClaudeCodeDiagnostic[] = [];
    const { instance } = await (direct ? openDriverInstance : openTestInstance)(t, [], { credentials: 'harness-login',
      pathToClaudeCodeExecutable: fixture.claude.path, env: fixture.env, onDiagnostic: (entry) => reports.push(entry) });
    const { authentication } = instance.adapter;
    if (authentication.kind !== 'supported') return assert.fail('sign-in is supported');
    const signOutCaller = new AbortController();
    const signingOut = authentication.signOut!({ signal: signOutCaller.signal });
    await fixture.waitForDescendant();
    if (caller === 'left before disposal') leave(signOutCaller, 'The sign-out caller left.');
    assert.deepEqual(await (caller === 'left before disposal' ? signingOut : Promise.all([signingOut, instance.dispose()]).then(([out]) => out)),
      { status: 'accepted' });
    if (caller === 'left before disposal') await instance.dispose();
    await delay(500);
    assert.deepEqual(late(reports), caller === 'left before disposal' ? ['sign_out:accepted'] : []);
  });
}

for (const direct of [true, false]) for (const caller of ['left before disposal', 'still waiting as disposal began'] as const) {
  const route = direct ? 'raw' : 'registry';
  test(`${route}: an opening's mode selection, its caller ${caller}`, { timeout: 30_000 }, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, termGrace: 3_000, steps: [
      { awaitControl: 'set_permission_mode' }, { pause: 1_000 }, { respond: 'set_permission_mode' },
    ] }, { onDiagnostic: (entry) => reports.push(entry) }, direct);
    const openingCaller = new AbortController();
    const opening = settled(peer.instance.adapter.createSession({
      sessionId: parseAgentSessionId('departure-moment-opening'), workingDirectory: peer.directory, signal: openingCaller.signal,
      onBindingCreated: () => undefined, configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('departure-moment-1'),
        catalogRevision: 1, selections: [{ key: 'permission_mode', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'acceptEdits' } }] },
    } as never));
    await until(async () => controlsIn(await peer.traffic(), 'set_permission_mode').length === 1);
    await delay(150);
    if (caller === 'left before disposal') leave(openingCaller, 'The opening caller left.');
    const disposed = settled(peer.instance.dispose());
    assert.notEqual(await opening, 'returned');
    await disposed;
    await delay(1_500);
    const selections = late(reports).filter((entry) => entry.startsWith('mode:'));
    assert.equal(selections.length, caller === 'left before disposal' ? 1 : 0, JSON.stringify(late(reports)));
  });
}
