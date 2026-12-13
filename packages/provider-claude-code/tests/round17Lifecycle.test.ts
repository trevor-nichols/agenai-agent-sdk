import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import { loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { peerFromRecording } from './support/cliPeer.js';
import { launched, result, run } from './support/planPeer.js';
import { controlsIn, INITIALIZE, notice, openRealPeer, PEER_SESSION, settlesWithin, until, userFramesIn } from './support/realPeer.js';

const recording = loadClaudeCodeFixture('config');
const init = recording.events.flatMap((event) => {
  if (event.kind !== 'message') return [];
  const frame = event.message as { type?: string; subtype?: string; user_message_uuids?: readonly string[] };
  return frame.type === 'system' && frame.subtype === 'init' ? [frame] : [];
})[0]!;
const promptId = init.user_message_uuids![0]!;
const late = (reports: readonly ClaudeCodeDiagnostic[], operation: string) =>
  reports.filter((report) => report.reasonCode === 'claude_code_abandoned_call_settled' && report.operation === operation).map(({ outcome }) => outcome);

for (const direct of [true, false]) {
  const route = direct ? 'raw' : 'registry';
  test(`${route} pre-aborted first close leaves a running turn alone`, async (t) => {
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [
      { awaitUser: promptId }, { awaitControl: 'interrupt' }, { respond: 'interrupt' }, { write: result(promptId, 1) },
    ] }, {}, direct);
    const session = await peer.session();
    const turn = run(session, 'pre-aborted-close', 'default').catch(() => undefined);
    await until(async () => userFramesIn(await peer.traffic()).length === 1);

    const reason = new DOMException('The caller canceled close.', 'AbortError');
    const signal = AbortSignal.abort(reason);
    const closing = Promise.resolve().then(() => session.close({ reason: 'shutdown', signal }));
    assert.equal((await settlesWithin(350, closing)).outcome, 'rejected');
    await assert.rejects(closing, (error) => error === reason);
    assert.equal(controlsIn(await peer.traffic(), 'interrupt').length, 0);

    await session.close({ reason: 'shutdown' });
    await turn;
    assert.equal(controlsIn(await peer.traffic(), 'interrupt').length, 1);
  });

  for (const version of ['2.1.328', '2.1.332']) for (const stage of ['before-send', 'before-ack', 'after-ack']) {
    test(`${route} turn abort ${stage} with ${version} evidence`, async (t) => {
      const reports: ClaudeCodeDiagnostic[] = [];
      const evidence = version === '2.1.328' ? { ...init, session_id: PEER_SESSION }
        : { type: 'command_lifecycle', state: 'started', command_uuid: promptId };
      const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [
        { awaitUser: promptId },
        ...(stage === 'after-ack' ? [{ write: evidence }, { write: notice(17) }] : []),
        { awaitControl: 'interrupt' }, { pause: 750 },
        ...(stage === 'before-ack' ? [{ write: evidence }] : []), { write: result(promptId, 1) },
      ] }, { limits: { interruptGraceMs: 2_000 }, onDiagnostic: (entry) => reports.push(entry) }, direct);
      const session = await peer.session();
      const caller = new AbortController();
      const execution = session.startTurn({ turnId: parseAgentTurnId('caller-abort'), interactionMode: 'default',
        parts: [{ type: 'text', text: 'Go.' }], signal: caller.signal });
      const reader = execution.outputs[Symbol.asyncIterator]();
      if (stage !== 'before-send') {
        await reader.next();
        await until(async () => userFramesIn(await peer.traffic()).length === 1);
        if (stage === 'after-ack') {
          for (;;) {
            const pull = await reader.next();
            assert.equal(pull.done, false);
            if (pull.value.kind === 'event' && pull.value.event.type === 'runtime.warning'
              && (pull.value.event.payload as { message: string }).message === 'notice 17') break;
          }
        }
      }
      const first = stage === 'before-send' ? undefined : reader.next();
      caller.abort();
      const pull = first ?? reader.next();
      assert.equal((await settlesWithin(350, pull)).outcome, 'rejected');
      await assert.rejects(pull, { name: 'AbortError' });
      if (stage === 'before-ack') await until(() => late(reports, 'prompt').length === 1);
      await session.close({ reason: 'shutdown' });
      assert.deepEqual(late(reports, 'prompt'), stage === 'before-ack' ? ['answered'] : []);
      if (stage === 'before-send') assert.equal(userFramesIn(await peer.traffic()).length, 0);
    });
  }


}

const model = { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet', supportedEffortLevels: ['low', 'high'] };
const withModels = { ...INITIALIZE, response: { ...INITIALIZE.response, response: { ...INITIALIZE.response.response, models: [model] } } };

for (const [key, subtype] of [['model', 'set_model'], ['effort', 'apply_flag_settings'], ['permission_mode', 'set_permission_mode']] as const) {
  for (const order of ['exit', 'close-then-dispose', 'dispose-then-close', 'abort-then-close', 'abort-before-dispatch'] as const) {
    test(`sent ${key} setting and ${order}`, async (t) => {
      const reports: ClaudeCodeDiagnostic[] = [];
      const peer = await openRealPeer(t, { responses: { initialize: [withModels] }, steps: [
        { awaitControl: subtype }, ...(order === 'exit' ? [{ exit: 1 }] : [{ pause: 10_000 }]), { respond: subtype },
      ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 350 } }, true);
      const session = await peer.session();
      const configuration = session.configuration;
      assert.equal(configuration.kind, 'selectable');
      const catalog = await configuration.listConfiguration();
      const field = catalog.fields.find((entry) => entry.key === key);
      assert.equal(field?.fieldKind, 'single_select');
      const caller = new AbortController();
      const selecting = Promise.resolve(configuration.applyConfigurationSelection({
        selection: { key, expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision,
          value: { fieldKind: 'single_select', optionId: key === 'permission_mode' ? 'plan' : 'claude-default' } }, signal: caller.signal,
        ...(order === 'abort-before-dispatch' ? { onProviderExecutionStarted: () => caller.abort() } : {}),
      }));
      if (order === 'abort-before-dispatch') {
        await assert.rejects(selecting, { name: 'AbortError' });
        await session.close({ reason: 'shutdown' });
        assert.equal(controlsIn(await peer.traffic(), subtype).length, 0);
        return;
      }
      await until(async () => controlsIn(await peer.traffic(), subtype).length === 1);
      if (order === 'abort-then-close') {
        caller.abort();
        assert.equal((await settlesWithin(300, selecting)).outcome, 'resolved');
      }
      const close = () => session.close({ reason: 'shutdown' });
      const dispose = () => peer.instance.dispose();
      if (order === 'close-then-dispose') await Promise.all([close(), dispose()]);
      if (order === 'dispose-then-close') await Promise.all([dispose(), close()]);
      const selected = await selecting;
      assert.equal(selected.status, 'accepted');
      assert.ok(selected.outputs?.some((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
        && (output.event.payload as { code: string }).code === 'claude_code_setting_unconfirmed'));
      await close();
      await dispose();
      assert.deepEqual(late(reports, key === 'permission_mode' ? 'mode' : key), order === 'abort-then-close' ? ['unanswered'] : []);
    });
  }
}

test('a plan restore applied before Claude exits without its reply is unconfirmed', async (t) => {
  const reports: ClaudeCodeDiagnostic[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitUser: 'restore-turn' }, { awaitControl: 'interrupt' }, { write: result('restore-turn', 1) },
  ] }, { limits: { interruptGraceMs: 2_000 }, onDiagnostic: (entry) => reports.push(entry) }, true);
  const executable = join(peer.directory, 'claude');
  const source = await readFile(executable, 'utf8');
  const anchor = 'const frames = script.responses[subtype] || [];';
  assert.equal(source.split(anchor).length, 2);
  await writeFile(executable, source.replace(anchor, `if (subtype === 'set_permission_mode' && request.request.mode === 'default') {
    mode = request.request.mode;
    traffic({applied: mode});
    process.exit(1);
  }
  ${anchor}`));
  const session = await peer.session();
  const turn = run(session, 'restore-on-close', 'plan');
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  await session.close({ reason: 'shutdown' });
  const warnings = (await turn).flatMap((event) => event.type === 'runtime.warning' ? [(event.payload as { code: string }).code] : []);
  assert.equal((await peer.traffic()).filter((row) => 'applied' in row && row.applied === 'default').length, 1);
  assert.ok(warnings.includes('claude_code_mode_restore_unconfirmed'));
  assert.ok(![...warnings, ...reports.map(({ reasonCode }) => reasonCode)].includes('claude_code_mode_not_restored'));
});

for (const direct of [true, false]) for (const first of ['close', 'dispose']) {
  for (const departure of ['before-reply', 'after-reply', 'close-wait']) test(`permission reply crosses ${first}, ${departure}, raw=${direct}`, async (t) => {
    const { behavior: { peer: scripted } } = peerFromRecording(loadClaudeCodeFixture('interrupt'));
    assert.ok(scripted);
    const peer = await openRealPeer(t, scripted, { limits: { interruptGraceMs: 600 } }, direct);
    const session = await peer.session();
    const execution = session.startTurn({ turnId: parseAgentTurnId('approval-abort'), interactionMode: 'default',
      parts: [{ type: 'text', text: 'Go.' }] });
    const reader = execution.outputs[Symbol.asyncIterator]();
    for (;;) {
      const next = await reader.next();
      assert.equal(next.done, false);
      if (next.value.kind !== 'event' || next.value.event.type !== 'request.opened') continue;
      const caller = new AbortController();
      const { request } = next.value.event.payload as { request: { requestId: string } };
      if (departure === 'before-reply') caller.abort();
      const reply = Promise.resolve().then(() => execution.resolveRequest({ signal: caller.signal,
        resolution: { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'allow-once' },
      } as never));
      if (departure === 'before-reply') await assert.rejects(reply, { name: 'AbortError' });
      else {
        if (departure === 'after-reply') await new Promise<void>((resolve) => setImmediate(resolve));
        const closeCaller = new AbortController();
        const close = () => session.close({ reason: 'shutdown', signal: closeCaller.signal });
        const dispose = () => peer.instance.dispose();
        const firstCleanup = first === 'close' ? close() : dispose();
        const secondCleanup = first === 'close' ? dispose() : close();
        if (departure === 'close-wait') closeCaller.abort();
        caller.abort();
        assert.notEqual((await settlesWithin(300, reply)).outcome, 'pending');
        if (departure === 'close-wait') assert.notEqual((await settlesWithin(300, first === 'close' ? firstCleanup : secondCleanup)).outcome, 'pending');
        await Promise.allSettled([firstCleanup, secondCleanup]);
      }
      break;
    }
    await peer.instance.dispose();
  });
}

test('returning a raw reader ends an outstanding pull before the peer answers the interrupt', async (t) => {
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [
    { awaitUser: promptId }, { awaitControl: 'interrupt' }, { pause: 1_200 },
    { write: { type: 'command_lifecycle', state: 'started', command_uuid: promptId } }, { write: result(promptId, 1) },
  ] }, { limits: { interruptGraceMs: 2_000 } }, true);
  const session = await peer.session();
  const execution = session.startTurn({ turnId: parseAgentTurnId('returned-reader'), interactionMode: 'default',
    parts: [{ type: 'text', text: 'Go.' }] });
  const reader = execution.outputs[Symbol.asyncIterator]();
  await reader.next();
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  const pending = reader.next();
  assert.equal((await reader.return!()).done, true);
  assert.equal((await settlesWithin(350, pending)).outcome, 'resolved');
  assert.equal((await pending).done, true);
  await session.close({ reason: 'shutdown' });
  assert.equal(controlsIn(await peer.traffic(), 'interrupt').length, 1);
});
