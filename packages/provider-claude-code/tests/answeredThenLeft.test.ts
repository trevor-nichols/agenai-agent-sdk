// ------------------------------------------------------------------------------------------------
//                answeredThenLeft.test.ts - A caller present when Claude answers, gone before it receives its result
// ------------------------------------------------------------------------------------------------
// Each public write here hands its caller the result only after more of Claude's word than the answer (the turn's end after an
// interrupt, Claude's report of a mode, the end of `/compact`, the read that confirms a sign-out). A caller that leaves in that window
// gets `accepted` (or `unconfirmed`), so Claude's answer is reported to it once, late, on both entry points; a sign-in attempt that
// settled before its reader pulled it is reported once the reader leaves.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { createAuthenticationFixture, readProgress, startLogin } from './support/authenticationFixture.js';
import { config, invocation, recorded } from './support/compaction.js';
import { openDriverInstance, openTestInstance } from './support/harness.js';
import { launched, result, run } from './support/planPeer.js';
import { INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, until, userFramesIn } from './support/realPeer.js';

type Traffic = () => Promise<readonly { out?: unknown; recorded?: string }[]>;
const late = (reports: readonly ClaudeCodeDiagnostic[], operation: string) => reports
  .filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled' && entry.operation === operation).map(({ outcome }) => outcome);
const answered = async (traffic: Traffic, subtype: string) => (await traffic()).some((row) => String(row.out).startsWith(`response:${subtype}:`));
const wrote = async (traffic: Traffic, type: string) => (await traffic()).some((row) => row.recorded?.includes(`"type":"${type}"`));
const status = (permissionMode: string, index: number) => ({ type: 'system', subtype: 'status', status: null, permissionMode,
  session_id: PEER_SESSION, uuid: peerUuid(30_000 + index) });
const interruptEnd = JSON.parse(readFileSync('fixtures/claude-code-2.1.328/sdk/interrupt.json', 'utf8')).events
  .find(({ message }: { message?: { type: string; terminal_reason?: string } }) => message?.type === 'result' && message.terminal_reason === 'aborted_tools').message;
const compactRow = (recorded(config, 'supportedCommands')[0]!.result as { name: string }[]).find((row) => row.name === 'compact')!;
const withCompact = { ...INITIALIZE, response: { ...INITIALIZE.response, response: { ...INITIALIZE.response.response, commands: [compactRow] } } };

for (const direct of [true, false]) {
  const route = direct ? 'raw' : 'registry';

  test(`${route}: an interrupt caller leaving after Claude answered, before the turn ended, gets one late report`, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ awaitUser: 'prompt-1' },
      { awaitControl: 'interrupt' }, { respond: 'interrupt' }, { pause: 800 }, { write: { ...interruptEnd, session_id: PEER_SESSION, user_message_uuids: ['prompt-1'] } }] },
    { limits: { interruptGraceMs: 3_000 }, onDiagnostic: (entry) => reports.push(entry) }, direct);
    const session = await peer.session();
    const turnId = parseAgentTurnId('answered-then-left');
    const turn = run(session, turnId, 'default').catch(() => undefined);
    await until(async () => userFramesIn(await peer.traffic()).length === 1);
    if (session.interruption.kind !== 'supported') return assert.fail('interrupts are supported');
    const caller = new AbortController();
    const interrupting = Promise.resolve(session.interruption.interruptTurn({ turnId, reason: 'user_requested', signal: caller.signal }));
    await until(() => answered(peer.traffic, 'interrupt'));
    await delay(100);
    caller.abort();
    assert.equal((await interrupting).status, 'accepted');
    await turn;
    await until(() => late(reports, 'interrupt').length > 0, 3_000).catch(() => undefined);
    await delay(200);
    await session.close({ reason: 'shutdown' });
    assert.deepEqual(late(reports, 'interrupt'), ['answered']);
  });

  test(`${route}: a mode selection's caller leaving after Claude answered, before Claude reported the mode, gets one late report`, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ awaitControl: 'set_permission_mode' },
      { respond: 'set_permission_mode' }, { pause: 800 }, { write: status('acceptEdits', 1) }] },
    { limits: { interruptGraceMs: 3_000 }, onDiagnostic: (entry) => reports.push(entry) }, direct);
    const session = await peer.session();
    if (session.configuration.kind !== 'selectable') return assert.fail('selectable');
    const catalog = await session.configuration.listConfiguration();
    const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
    const caller = new AbortController();
    const selecting = Promise.resolve(session.configuration.applyConfigurationSelection({ selection: { key: 'permission_mode',
      expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: 'acceptEdits' } },
    signal: caller.signal } as never));
    await until(() => answered(peer.traffic, 'set_permission_mode'));
    await delay(100);
    caller.abort();
    assert.equal(((await selecting) as { status: string }).status, 'accepted');
    await until(() => late(reports, 'mode').length > 0, 3_000).catch(() => undefined);
    await delay(200);
    await session.close({ reason: 'shutdown' });
    assert.deepEqual(late(reports, 'mode'), ['answered']);
  });

  test(`${route}: a plan turn's reader leaving after Claude answered its setter, before Claude reported plan mode, gets one late report`, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ awaitControl: 'set_permission_mode' },
      { respond: 'set_permission_mode' }, { pause: 800 }, { write: status('plan', 1) }, { awaitControl: 'set_permission_mode' },
      { respond: 'set_permission_mode' }, { write: status('default', 2) }] },
    { limits: { interruptGraceMs: 3_000 }, onDiagnostic: (entry) => reports.push(entry) }, direct);
    const session = await peer.session();
    const caller = new AbortController();
    const reader = session.startTurn({ turnId: parseAgentTurnId('plan-answered-then-left'), interactionMode: 'plan',
      parts: [{ type: 'text', text: 'Plan.' }], signal: caller.signal }).outputs[Symbol.asyncIterator]();
    const pulled = reader.next().then(() => 'output', (error: Error) => error.name);
    await until(() => answered(peer.traffic, 'set_permission_mode'));
    await delay(100);
    caller.abort();
    assert.equal(await pulled, 'AbortError');
    await until(() => late(reports, 'mode_plan').length > 0, 3_000).catch(() => undefined);
    await delay(200);
    await session.close({ reason: 'shutdown' });
    assert.deepEqual(late(reports, 'mode_plan'), ['answered']);
    assert.equal(userFramesIn(await peer.traffic()).length, 0, 'the plan turn sent no prompt');
  });

  test(`${route}: a plan turn's reader leaving after its turn started received the setter's answer with that start, so nothing reports it`, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ awaitControl: 'set_permission_mode' },
      { respond: 'set_permission_mode' }, { write: status('plan', 1) }, { awaitUser: 'plan-prompt' }, { awaitControl: 'interrupt' },
      { respond: 'interrupt' }, { write: result('plan-prompt', 1) }, { awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' },
      { write: status('default', 2) }] },
    { limits: { interruptGraceMs: 3_000 }, onDiagnostic: (entry) => reports.push(entry) }, direct);
    const session = await peer.session();
    const caller = new AbortController();
    const reader = session.startTurn({ turnId: parseAgentTurnId('plan-started-then-left'), interactionMode: 'plan',
      parts: [{ type: 'text', text: 'Plan.' }], signal: caller.signal }).outputs[Symbol.asyncIterator]();
    const first = await reader.next();
    assert.equal(first.done === false && first.value.kind === 'event' ? first.value.event.type : undefined, 'turn.started');
    await until(async () => userFramesIn(await peer.traffic()).length === 1);
    caller.abort();
    await until(() => late(reports, 'mode_restore').length > 0, 5_000).catch(() => undefined);
    await delay(200);
    await session.close({ reason: 'shutdown' });
    assert.deepEqual(late(reports, 'mode_plan'), []);
  });

  test(`${route}: a compaction caller leaving after Claude took /compact, before the compaction ended, gets one late report`, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, { responses: { initialize: [withCompact] }, steps: [{ awaitUser: 'compact-prompt' },
      { write: { type: 'command_lifecycle', state: 'started', command_uuid: 'compact-prompt' } }, { pause: 800 }, { write: result('compact-prompt', 1) }] },
    { onDiagnostic: (entry) => reports.push(entry) }, direct);
    const session = await peer.session();
    if (session.operations.kind !== 'supported') return assert.fail('compaction is offered');
    const revision = (await session.operations.listOperations()).operations[0]!.revision;
    const caller = new AbortController();
    const compacting = Promise.resolve(session.operations.invokeOperation({ ...invocation('compact-answered', revision), signal: caller.signal,
      onOutput: () => undefined }));
    await until(() => wrote(peer.traffic, 'command_lifecycle'));
    await delay(100);
    caller.abort();
    assert.equal((await compacting).status, 'accepted');
    await until(() => late(reports, 'compact').length > 0, 3_000).catch(() => undefined);
    await delay(200);
    await session.close({ reason: 'shutdown' });
    assert.deepEqual(late(reports, 'compact'), ['answered']);
  });

  test(`${route}: a sign-out caller leaving after Claude signed out, while the confirming read runs, gets one late report`, async (t) => {
    const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription' } });
    const reports: ClaudeCodeDiagnostic[] = [];
    const { instance } = await (direct ? openDriverInstance : openTestInstance)(t, [], { credentials: 'harness-login',
      pathToClaudeCodeExecutable: fixture.claude.path, env: fixture.env, limits: { probeTimeoutMs: 700 }, onDiagnostic: (entry) => reports.push(entry) });
    const { authentication } = instance.adapter;
    if (authentication.kind !== 'supported' || !authentication.signOut) return assert.fail('sign-out is supported');
    await fixture.update({ statusFailure: 'hang' });
    const reads = (await fixture.invocations('auth status')).length;
    const caller = new AbortController();
    const signingOut = Promise.resolve(authentication.signOut({ signal: caller.signal }));
    await until(async () => (await fixture.invocations('auth logout')).length === 1 && (await fixture.invocations('auth status')).length > reads);
    caller.abort();
    assert.equal((await signingOut).status, 'accepted');
    await until(() => late(reports, 'sign_out').length > 0, 5_000).catch(() => undefined);
    await delay(200);
    assert.deepEqual(late(reports, 'sign_out'), ['accepted']);
  });

  for (const leaving of ['return', 'abort'] as const) {
    test(`${route}: a sign-in reader leaving (${leaving}) after Claude confirmed the login, before pulling it, gets one late report`, async (t) => {
      const fixture = await createAuthenticationFixture(t);
      const reports: ClaudeCodeDiagnostic[] = [];
      const { instance } = await (direct ? openDriverInstance : openTestInstance)(t, [], { credentials: 'harness-login',
        pathToClaudeCodeExecutable: fixture.claude.path, env: fixture.env, onDiagnostic: (entry) => reports.push(entry) });
      const { authentication } = instance.adapter;
      if (authentication.kind !== 'supported') return assert.fail('sign-in is supported');
      const caller = new AbortController();
      const events = startLogin({ authentication }, `confirmed-${leaving}`, { signal: caller.signal });
      const prompt = await readProgress(events);
      assert.ok(prompt.status === 'awaiting_user' && prompt.interaction?.kind === 'command');
      await fixture.runInUserTerminal(fixture.claude.path, ['auth', 'login', '--claudeai']);
      const reads = (await fixture.invocations('auth status')).length;
      // The next poll reads the new login and settles the attempt; nothing is pulled.
      await until(async () => (await fixture.invocations('auth status')).length > reads, 5_000);
      await delay(1_500);
      if (leaving === 'return') await events.return!();
      else caller.abort();
      await delay(200);
      assert.deepEqual(late(reports, 'login'), ['completed']);
    });
  }
}
