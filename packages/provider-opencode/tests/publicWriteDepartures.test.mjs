// ------------------------------------------------------------------------------------------------
//                publicWriteDepartures.test.mjs - Item 7 (review 46 A): a public write whose caller leaves reports OpenCode's answer once, on both routes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId } from '@agen-ai/agent-protocol';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, select, until } from './support/harness.js';
import { direct, fetchGate, RECORDED, releaseScriptedInterrupt, SESSION_PATH } from './support/lifecycleScene.js';
import { openCodeSymbolCensus, openCodeWriteCalls } from './support/symbolCensus.js';

const LATE = 'opencode_write_settled_unawaited';
const LIMITS = { serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 2800, disposeTimeoutMs: 3600 };
const TURN = readOpenCodeRecording('native-turn');
const PERMISSION = TURN.find(({ event }) => event.type === 'permission.asked');
const FORM = readOpenCodeRecording('todos-mcp-question-subagent').find(({ event }) => event.type === 'form.created');
const DELIVERED = TURN.findIndex(({ event }) => event.type === 'session.inbox.delivered');
const INTERRUPTED = { ...readOpenCodeRecording('nested-subagents-interrupt')
  .find(({ event }) => event.type === 'session.execution.interrupted' && event.data.sessionID === OPENCODE_TEST_SESSION), gate: 'interrupt' };
const QUEUED = { gate: 'prompt', event: { type: 'session.inbox.enqueued',
  data: { inboxID: 'msg_departure_queued', sessionID: OPENCODE_TEST_SESSION, item: { type: 'user', payload: { text: 'go' } } } } };
const STAGED = { [OPENCODE_TEST_SESSION]: { ...RECORDED.sessions[OPENCODE_TEST_SESSION], revert: { messageID: 'msg_second' } } };
const outcome = (work) => Promise.resolve(work).then((value) => value?.status ?? (value?.done === false ? 'output' : 'resolved'),
  (error) => error?.reasonCode ?? error?.name);
const promptly = (work) => Promise.race([work, delay(400, 'pending', { ref: false })]);

async function openedRequest(reader) {
  for (;;) {
    const row = await reader.next();
    assert.equal(row.done, false, 'the recording opens a live request');
    if (row.value.event?.type === 'request.opened') return row.value.event.payload.request;
  }
}

const answer = (request, operation) => operation === 'permission.reply' ? select(request, 'once') : {
  requestKind: 'elicitation', requestId: request.requestId, ...(operation === 'form.cancel' ? { disposition: 'canceled' } : {
    disposition: 'answered', answers: request.fields.map((field) => field.kind === 'single_select'
      ? { fieldId: field.fieldId, kind: field.kind, value: field.options[0].value } : { fieldId: field.fieldId, kind: 'text', value: 'Red' }) }) };

const operate = (operationId) => ({ session, signal }) => session.operations.invokeOperation({ signal, onOutput: () => undefined,
  observationTurnId: `observe-${operationId}`, invocation: { invocationId: parseAgentOperationInvocationId(`${operationId}-departure`),
    operationId: parseAgentOperationId(operationId), expectedRevision: 1, values: [] } });

/** A request answer: the turn runs to the native request, then the answer is sent for `signal`. */
const requestAnswer = (operation, native, method, path) => ({ operation, site: `src/node/requests/reply.ts ${operation}`,
  held: (url, verb) => verb === method && url.includes(path), scene: { events: [[...openCodeSyntheticTurn([native]).slice(0, -1), INTERRUPTED]] },
  async prepare({ session, keep }) {
    const turn = session.startTurn(openCodeTurn('Observe'));
    return { turn, request: await openedRequest(keep(turn.outputs[Symbol.asyncIterator]())) };
  },
  send: ({ signal, prepared }) => prepared.turn.resolveRequest({ resolution: answer(prepared.request, operation), signal }) });

/**
 * Every public write the provider sends, by its census site. Each leaves its caller while OpenCode's answer is in
 * flight (the withdrawal: as its caller leaves), and OpenCode's answer is reported exactly once.
 */
const WRITES = [
  requestAnswer('permission.reply', PERMISSION, 'POST', '/permission/'),
  requestAnswer('form.reply', FORM, 'POST', '/form/'),
  requestAnswer('form.cancel', FORM, 'DELETE', '/form/'),
  { operation: 'session.switchAgent', site: 'src/node/settingOwnership.ts OPERATIONS[input.setting]', held: (url, verb) => verb === 'POST' && url === `${SESSION_PATH}/agent`,
    send: ({ session, signal }) => session.configuration.applyConfigurationSelection({ signal,
      selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'triage' } } }) },
  { operation: 'session.interrupt', site: 'src/node/teardown.ts session.interrupt', held: (url, verb) => verb === 'POST' && url.endsWith('/interrupt'),
    scene: { events: [[...TURN.slice(1, DELIVERED + 1), INTERRUPTED]], interruptEventsHeld: true },
    async prepare({ session, harness, keep }) {
      const command = openCodeTurn('Observe');
      const reader = keep(session.startTurn(command).outputs[Symbol.asyncIterator]());
      assert.equal((await reader.next()).done, false);
      await until(() => harness.requests().some(({ kind }) => kind === 'delivered'), 'the prompt delivered');
      return { turnId: command.turnId, reader };
    },
    send: ({ session, signal, prepared }) => session.interruption.interruptTurn({ turnId: prepared.turnId, reason: 'user_requested', signal }) },
  { operation: 'session.prompt', site: "src/node/promptSubmission.ts compact ? 'session.compact' : 'session.prompt'",
    held: (url, verb) => verb === 'POST' && url === `${SESSION_PATH}/prompt`,
    send: ({ session, signal, keep }) => keep(session.startTurn({ ...openCodeTurn('Observe'), signal }).outputs[Symbol.asyncIterator]()).next() },
  { operation: 'session.compact', site: "src/node/promptSubmission.ts compact ? 'session.compact' : 'session.prompt'",
    held: (url, verb) => verb === 'POST' && url === `${SESSION_PATH}/compact`, scene: { events: ['compaction'] }, send: operate('compact-session') },
  // OpenCode queued the prompt (it runs another client's work) and the reader leaves before its answer: the turn withdraws it.
  { operation: 'session.inbox.cancel', site: 'src/node/teardown.ts session.inbox.cancel', scene: { events: [[QUEUED]] },
    held: (url, verb) => verb === 'DELETE' && url.includes('/inbox/'), leavesAt: (url, verb) => verb === 'POST' && url === `${SESSION_PATH}/prompt`,
    send: ({ session, signal, keep }) => keep(session.startTurn({ ...openCodeTurn('Observe'), signal }).outputs[Symbol.asyncIterator]()).next() },
  { operation: 'session.revert.stage', site: 'src/node/revert.ts session.revert.stage', held: (url, verb) => verb === 'POST' && url.endsWith('/revert/stage'),
    scene: { messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_turn_one', type: 'user' }] } }, send: operate('revert-last-turn') },
  { operation: 'session.revert.commit', site: 'src/node/revert.ts session.revert.commit', held: (url, verb) => verb === 'POST' && url.endsWith('/revert/commit'),
    scene: { sessions: STAGED }, send: operate('keep-revert') },
  { operation: 'session.revert.clear', site: 'src/node/revert.ts session.revert.clear', held: (url, verb) => verb === 'DELETE' && url.endsWith('/revert'),
    scene: { sessions: STAGED }, send: operate('undo-revert') },
];

/** The sites whose departures other files already prove, both routes, with the same late report. */
const ELSEWHERE = {
  'src/node/sessionBinding.ts request.operation': 'callerWaitMatrix: session.create and session.fork settle after their caller leaves',
  'src/node/sessionBinding.ts session.update': 'callerWaitMatrix: session.update settles after its caller leaves',
  'src/node/authentication/signOut.ts credential.remove': 'callerWaitMatrix: credential.remove settles after its caller leaves',
  'src/node/authentication/oauthAttempt.ts integration.connect.oauth': 'callerWaitMatrix: sign-in aborts while recovering an accepted OAuth start',
  'src/node/authentication/oauthAttempt.ts integration.oauth.cancel': 'callerWaitMatrix: expiry cancellation keeps the reader\'s ownership',
};

test('every write site in the census is left by its caller here or in a named test', () => {
  const sites = new Set(openCodeWriteCalls(openCodeSymbolCensus()).map(({ file, operation }) => `${file} ${operation}`));
  assert.deepEqual([...new Set([...WRITES.map(({ site }) => site), ...Object.keys(ELSEWHERE)])].sort(), [...sites].sort());
});

for (const raw of [false, true]) {
  const route = raw ? 'raw' : 'registry';
  for (const write of WRITES) {
    test(`${route} ${write.operation}: the caller leaves with OpenCode's answer in flight, which is reported once`, { timeout: 15_000 }, async () => {
      const late = [];
      const gate = fetchGate(write.held, { answerFirst: true });
      const leaving = fetchGate(write.leavesAt ?? (() => false), { answerFirst: true });
      const heldInterrupt = write.scene?.interruptEventsHeld;
      const interruptAnswer = Promise.withResolvers();
      let interrupt;
      const fetch = (url, init) => {
        const target = new URL(String(url));
        if (!write.held(target.pathname, init?.method ?? 'GET')) return leaving.fetch(url, init);
        if (heldInterrupt) interrupt = target;
        return gate.fetch(url, init);
      };
      const options = { limits: LIMITS, fetch, onDiagnostic(row) {
        if (row.reasonCode !== LATE) return;
        late.push(row.operation);
        if (heldInterrupt && row.operation === write.operation) interruptAnswer.resolve([row.outcome, row.status]);
      } };
      const scene = { ...RECORDED, ...write.scene };
      const harness = raw ? await direct('attached', scene, options) : await createOpenCodeAttachHarness(scene, { options });
      const readers = [];
      const keep = (reader) => { readers.push(reader); return reader; };
      try {
        const session = await harness.resumeSession();
        const controller = new AbortController();
        const context = { session, harness, signal: controller.signal, keep };
        const prepared = await write.prepare?.(context);
        gate.arm();
        leaving.arm();
        const left = outcome(write.send({ ...context, prepared }));
        // A withdrawal is sent because its caller left, at the earlier answer it was waiting for.
        if (write.leavesAt) {
          assert.equal(await Promise.race([leaving.entered.then(() => 'held'), delay(4500, 'unsent', { ref: false })]), 'held');
          controller.abort();
        }
        assert.equal(await Promise.race([gate.entered.then(() => 'sent'), write.leavesAt ? delay(4500, 'unsent', { ref: false }) : left]), 'sent',
          'OpenCode answered the write, held from the provider');
        controller.abort();
        assert.notEqual(await promptly(left), 'pending', 'the caller left at once');
        gate.release();
        leaving.release();
        if (heldInterrupt) {
          assert.deepEqual(await interruptAnswer.promise, ['answered', 200]);
          await releaseScriptedInterrupt(interrupt);
          interrupt = undefined;
          for (;;) {
            const next = await prepared.reader.next();
            assert.equal(next.done, false, 'the released interrupt ends the turn');
            if (next.value.event?.type === 'turn.completed') {
              assert.equal(next.value.event.payload.outcome, 'canceled');
              break;
            }
          }
        } else {
          await until(() => late.includes(write.operation), 'OpenCode\'s answer reported');
          await delay(300);
        }
      } finally {
        gate.release();
        leaving.release();
        try {
          if (interrupt) await releaseScriptedInterrupt(interrupt);
        } finally {
          await Promise.allSettled(readers.map((reader) => reader.return?.()));
          await harness.dispose();
        }
      }
      assert.deepEqual(late.filter((operation) => operation === write.operation), [write.operation], 'reported exactly once');
    });
  }
}
