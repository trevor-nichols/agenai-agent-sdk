// ------------------------------------------------------------------------------------------------
//                ownDepartures.test.mjs - A caller that leaves on its own keeps its one report whatever close does next, on both routes and servers (item 7, the 10:25 ruling, review 47 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId } from '@agen-ai/agent-protocol';

import { openCodeRecordingPath, readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, select, until } from './support/harness.js';
import { direct, fetchGate, RECORDED, SESSION_PATH } from './support/lifecycleScene.js';
import { OPENCODE_SIGN_IN_LIMITS, openCodeAuthentication, openCodeSignIn } from './support/signInRoutes.js';

const LATE = 'opencode_write_settled_unawaited';
const LIMITS = { serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 4000, disposeTimeoutMs: 5000 };
const TURN = readOpenCodeRecording('native-turn');
const PERMISSION = TURN.find(({ event }) => event.type === 'permission.asked');
const FORM = readOpenCodeRecording('todos-mcp-question-subagent').find(({ event }) => event.type === 'form.created');
const DELIVERED = TURN.findIndex(({ event }) => event.type === 'session.inbox.delivered');
const INTERRUPTED = { ...readOpenCodeRecording('nested-subagents-interrupt')
  .find(({ event }) => event.type === 'session.execution.interrupted' && event.data.sessionID === OPENCODE_TEST_SESSION), gate: 'interrupt' };
const STAGED = { [OPENCODE_TEST_SESSION]: { ...RECORDED.sessions[OPENCODE_TEST_SESSION], revert: { messageID: 'msg_second' } } };
const ENQUEUED = readOpenCodeRecording('image-and-skill').find(({ event }) => event?.type === 'session.inbox.enqueued').event;
const STEERABLE = [...openCodeSyntheticTurn([{ event: { type: 'session.text.started',
  data: { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_steer_target', ordinal: 0 } } }]).slice(0, -1),
{ gate: 'steer', event: { ...ENQUEUED, data: { ...ENQUEUED.data, sessionID: OPENCODE_TEST_SESSION, inboxID: 'msg_peer_steer' } } }, INTERRUPTED];
const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
/** Two saved OpenAI accounts for the sign-out to remove; OpenCode's default model is OpenAI's. */
const SIGNED_IN = {
  integrations: { ...catalogs.integrations, data: catalogs.integrations.data.map((entry) => ({ ...entry,
    connections: entry.id !== 'openai' ? [] : [{ type: 'credential', id: 'cred_openai_key', label: 'OpenAI', method: 'key' },
      { type: 'credential', id: 'cred_openai_oauth', label: 'OpenAI 2', method: 'oauth' }] })) },
  providers: { data: [...catalogs.providers.data, { id: 'anthropic', integrationID: 'anthropic', name: 'Anthropic' }] },
};
const outcome = (work) => Promise.resolve(work).then((value) => value?.status ?? (value?.done === false ? 'output' : 'resolved'),
  (error) => error?.reasonCode ?? error?.name);
const promptly = (work) => Promise.race([work, delay(400, 'pending', { ref: false })]);
const open = (raw, kind, scene, options) => raw ? direct(kind, scene, options)
  : kind === 'attached' ? createOpenCodeAttachHarness(scene, { options }) : createOpenCodeHarness(scene, { options });

async function readTo(reader, type) {
  for (;;) {
    const row = await reader.next();
    assert.equal(row.done, false, `the recording reaches ${type}`);
    if (row.value.event?.type === type) return row.value.event;
  }
}

const operate = (operationId) => ({ session, signal }) => session.operations.invokeOperation({ signal, onOutput: () => undefined,
  observationTurnId: `observe-${operationId}`, invocation: { invocationId: parseAgentOperationInvocationId(`${operationId}-own`),
    operationId: parseAgentOperationId(operationId), expectedRevision: 1, values: [] } });
const answer = (request, operation) => operation === 'permission.reply' ? select(request, 'once') : {
  requestKind: 'elicitation', requestId: request.requestId, ...(operation === 'form.cancel' ? { disposition: 'canceled' } : {
    disposition: 'answered', answers: request.fields.map((field) => field.kind === 'single_select'
      ? { fieldId: field.fieldId, kind: field.kind, value: field.options[0].value } : { fieldId: field.fieldId, kind: 'text', value: 'Red' }) }) };
const requestAnswer = (operation, native, method, path) => ({ label: operation, operation, held: (url, verb) => verb === method && url.includes(path),
  scene: { events: [[...openCodeSyntheticTurn([native]).slice(0, -1), INTERRUPTED]] },
  async prepare({ session, keep }) {
    const turn = session.startTurn(openCodeTurn('Observe'));
    return { turn, request: (await readTo(keep(turn.outputs[Symbol.asyncIterator]()), 'request.opened')).payload.request };
  },
  send: ({ signal, prepared }) => prepared.turn.resolveRequest({ resolution: answer(prepared.request, operation), signal }) });

/**
 * Every public session write, its caller leaving on its own while OpenCode's answer is in flight. OpenCode's own evidence
 * of a write (its inbox entry, its compaction, its interruption) is held back or absent, so only the answer, released
 * once close began, settles it.
 */
const WRITES = [
  { label: 'session.prompt', operation: 'session.prompt', held: (url, verb) => verb === 'POST' && url === `${SESSION_PATH}/prompt`,
    scene: { events: [[]] },
    send: ({ session, signal, keep }) => keep(session.startTurn({ ...openCodeTurn('Observe'), signal }).outputs[Symbol.asyncIterator]()).next() },
  { label: 'steer', operation: 'session.prompt', held: (url, verb) => verb === 'POST' && url === `${SESSION_PATH}/prompt`,
    evidence: (url, verb) => verb === 'GET' && url === `${SESSION_PATH}/inbox`, scene: { steered: true, events: [STEERABLE] },
    async prepare({ session, keep }) {
      const turn = session.startTurn(openCodeTurn('Observe'));
      await readTo(keep(turn.outputs[Symbol.asyncIterator]()), 'item.started');
      return turn;
    },
    send: ({ session, signal, prepared }) => session.steering.steerTurn({ turnId: prepared.turnId, signal, parts: [{ type: 'text', text: 'Also this' }] }) },
  { label: 'session.compact', operation: 'session.compact', held: (url, verb) => verb === 'POST' && url === `${SESSION_PATH}/compact`,
    scene: { events: [[]] }, send: operate('compact-session') },
  { label: 'session.switchAgent', operation: 'session.switchAgent', held: (url, verb) => verb === 'POST' && url === `${SESSION_PATH}/agent`,
    send: ({ session, signal }) => session.configuration.applyConfigurationSelection({ signal,
      selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'triage' } } }) },
  { label: 'session.revert.stage', operation: 'session.revert.stage', held: (url, verb) => verb === 'POST' && url.endsWith('/revert/stage'),
    scene: { messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_turn_one', type: 'user' }] } }, send: operate('revert-last-turn') },
  { label: 'session.revert.commit', operation: 'session.revert.commit', held: (url, verb) => verb === 'POST' && url.endsWith('/revert/commit'),
    scene: { sessions: STAGED }, send: operate('keep-revert') },
  { label: 'session.revert.clear', operation: 'session.revert.clear', held: (url, verb) => verb === 'DELETE' && url.endsWith('/revert'),
    scene: { sessions: STAGED }, send: operate('undo-revert') },
  { label: 'session.interrupt', operation: 'session.interrupt', held: (url, verb) => verb === 'POST' && url.endsWith('/interrupt'),
    scene: { events: [[...TURN.slice(1, DELIVERED + 1), INTERRUPTED]], interruptSettleMs: 600 },
    // On a spawned server close stops OpenCode, whose verified exit settles the interrupt during close.
    settledByStop: 'spawned',
    async prepare({ session, harness, keep }) {
      const command = openCodeTurn('Observe');
      assert.equal((await keep(session.startTurn(command).outputs[Symbol.asyncIterator]()).next()).done, false);
      await until(() => harness.requests().some(({ kind }) => kind === 'delivered'), 'the prompt delivered');
      return command;
    },
    send: ({ session, signal, prepared }) => session.interruption.interruptTurn({ turnId: prepared.turnId, reason: 'user_requested', signal }) },
  requestAnswer('permission.reply', PERMISSION, 'POST', '/permission/'),
  requestAnswer('form.reply', FORM, 'POST', '/form/'),
  requestAnswer('form.cancel', FORM, 'DELETE', '/form/'),
];

for (const raw of [false, true]) {
  const route = raw ? 'raw' : 'registry';
  for (const kind of ['attached', 'spawned']) {
    for (const write of WRITES) {
      test(`${route} ${kind} ${write.label}: a caller that left before close is reported once, close's caller staying`, { timeout: 20_000 }, async () => {
        const late = [];
        const gate = fetchGate(write.held, { answerFirst: true });
        const evidence = fetchGate(write.evidence ?? (() => false), { answerFirst: true });
        const fetch = (url, init) => (write.held(new URL(String(url)).pathname, init?.method ?? 'GET') ? gate : evidence).fetch(url, init);
        const harness = await open(raw, kind, { ...RECORDED, ...write.scene }, { limits: LIMITS, fetch,
          onDiagnostic(row) { if (row.reasonCode === LATE) late.push(row.operation); } });
        const readers = [];
        const keep = (reader) => { readers.push(reader); return reader; };
        let closing;
        try {
          const session = await harness.resumeSession();
          const controller = new AbortController();
          const context = { session, harness, signal: controller.signal, keep };
          const prepared = await write.prepare?.(context);
          gate.arm();
          evidence.arm();
          const left = outcome(write.send({ ...context, prepared }));
          assert.equal(await Promise.race([gate.entered.then(() => 'sent'), left]), 'sent', 'OpenCode answered the write, held from the provider');
          controller.abort();
          assert.notEqual(await promptly(left), 'pending', 'the caller left at once');
          closing = outcome(session.close({ reason: 'other' }));
          await delay(150);
          if (write.settledByStop !== kind) assert.equal(await promptly(closing), 'pending', 'close waits for OpenCode\'s answer');
          gate.release();
          evidence.release();
          assert.equal(await closing, 'resolved');
          await until(() => late.includes(write.operation), 'the departed caller\'s report');
          await delay(300);
          assert.deepEqual(late.filter((operation) => operation === write.operation), [write.operation], 'reported exactly once');
        } finally {
          gate.release();
          evidence.release();
          await closing;
          await Promise.allSettled(readers.map((reader) => reader.return?.()));
          await harness.dispose();
        }
      });
    }

    for (const latency of [undefined, 60]) {
      test(`${route} ${kind}: a turn reader returned with its prompt's answer ${latency ? `${latency} ms away` : 'held'} is reported once`
        + `${raw ? '' : ', the registry closing the session itself'}`, { timeout: 20_000 }, async () => {
        const late = [];
        const gate = fetchGate((url, verb) => verb === 'POST' && url === `${SESSION_PATH}/prompt`, { answerFirst: true });
        const sending = Promise.withResolvers();
        // Nothing held: the answer reaches the provider 60 ms after OpenCode gave it, as from a remote server.
        const fetch = latency ? async (url, init) => {
          const prompt = init?.method === 'POST' && new URL(String(url)).pathname === `${SESSION_PATH}/prompt`;
          if (prompt) sending.resolve();
          const response = await globalThis.fetch(url, init);
          if (prompt) await delay(latency);
          return response;
        } : gate.fetch;
        const harness = await open(raw, kind, { ...RECORDED, events: [openCodeSyntheticTurn([], 'msg_own_return')] }, { limits: LIMITS, fetch,
          onDiagnostic(row) { if (row.reasonCode === LATE) late.push(row.operation); } });
        try {
          const session = await harness.resumeSession();
          gate.arm();
          const reader = session.startTurn(openCodeTurn('Observe')).outputs[Symbol.asyncIterator]();
          const first = outcome(reader.next());
          await (latency ? sending.promise : gate.entered);
          await reader.return();
          if (!latency) await delay(300);
          gate.release();
          await first;
          await until(() => late.includes('session.prompt'), 'the returned reader\'s report');
          await delay(300);
          assert.deepEqual(late.filter((operation) => operation === 'session.prompt'), ['session.prompt']);
        } finally {
          gate.release();
          await harness.dispose();
        }
      });
    }

    // The controls: close takes over a revert whose caller still waits, the raw route answering that caller with close's
    // stop and the registry's stop handing it over, so close's callers decide. On a spawned server close's stop of OpenCode
    // settles the write before its caller could leave, so the leaving case runs attached.
    for (const closer of kind === 'attached' ? ['stays', 'leaves'] : ['stays']) {
      test(`${route} ${kind} session.revert.stage: a write close took from a caller still waiting, close's caller ${closer}: `
        + `${closer === 'stays' ? 'none' : 'one report'}`, { timeout: 20_000 }, async () => {
        const late = [];
        const gate = fetchGate((url, verb) => verb === 'POST' && url.endsWith('/revert/stage'), { answerFirst: true });
        const harness = await open(raw, kind, { ...RECORDED, messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_turn_one', type: 'user' }] } },
          { limits: LIMITS, fetch: gate.fetch, onDiagnostic(row) { if (row.reasonCode === LATE) late.push(row.operation); } });
        let closing;
        try {
          const session = await harness.resumeSession();
          gate.arm();
          const reverting = outcome(operate('revert-last-turn')({ session }));
          await gate.entered;
          const controller = new AbortController();
          closing = outcome(session.close({ reason: 'other', signal: controller.signal }));
          assert.notEqual(await promptly(reverting), 'pending', 'close\'s stop answered the revert\'s caller');
          if (kind === 'attached') assert.equal(await promptly(closing), 'pending', 'close waits for OpenCode\'s answer');
          if (closer === 'leaves') {
            controller.abort();
            assert.equal(await promptly(closing), 'AbortError', 'close\'s caller left at once');
          }
          gate.release();
          assert.equal(await closing, closer === 'stays' ? 'resolved' : 'AbortError');
          if (closer === 'leaves') await until(() => late.includes('session.revert.stage'), 'the handed write\'s report');
          await delay(300);
          assert.deepEqual(late.filter((operation) => operation === 'session.revert.stage'), closer === 'stays' ? [] : ['session.revert.stage']);
        } finally {
          gate.release();
          await closing;
          await harness.dispose();
        }
      });
    }

    test(`${route} ${kind} credential.remove: a sign-out caller that left before disposal is reported once per removal, disposal's caller staying`,
      { timeout: 20_000 }, async () => {
        const late = [];
        const gate = fetchGate((url, verb) => verb === 'DELETE' && url.startsWith('/api/credential/'), { answerFirst: true });
        const harness = await openCodeSignIn(kind, raw, { events: ['native-turn'], ...SIGNED_IN }, { limits: OPENCODE_SIGN_IN_LIMITS,
          fetch: gate.fetch, onDiagnostic(row) { if (row.reasonCode === LATE) late.push(row.operation); } });
        let disposal;
        try {
          const controller = new AbortController();
          gate.arm();
          const left = outcome(openCodeAuthentication(harness.instance).signOut({ signal: controller.signal }));
          await gate.entered;
          controller.abort();
          assert.equal(await promptly(left), 'accepted');
          disposal = outcome(harness.instance.dispose());
          await delay(150);
          assert.equal(await promptly(disposal), 'pending', 'disposal waits for OpenCode\'s answer');
          gate.release();
          assert.equal(await disposal, 'resolved');
          const removals = () => harness.requests().filter(({ method, path }) => method === 'DELETE' && path?.startsWith('/api/credential/')).length;
          await until(() => late.length >= removals(), 'each removal reported');
          await delay(300);
          assert.deepEqual(late, Array(removals()).fill('credential.remove'));
        } finally {
          gate.release();
          await disposal;
          await harness.dispose();
        }
      });
  }
}
