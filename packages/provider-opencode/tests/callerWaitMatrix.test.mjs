import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';

import { OPENCODE_PROVIDER_KEY } from '../src/index.js';
import { openCodeRecordingPath, readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { invoke } from './support/compactionHarness.js';
import {
  createOpenCodeHarness, OPENCODE_TEST_INSTANCE, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID,
  openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, select, until,
} from './support/harness.js';
import { fetchGate, RECORDED, selection, SESSION_PATH } from './support/lifecycleScene.js';
import { openCodeTestDriver } from './support/openCodeDriver.js';

const METHOD_ID = 'openai:chatgpt-browser';
const LOGIN = { attemptId: 'login:test-value-0000', flow: 'browser', methodId: METHOD_ID };
const TURN = readOpenCodeRecording('native-turn');
const PERMISSION = TURN.find(({ event }) => event.type === 'permission.asked');
const FORM = readOpenCodeRecording('todos-mcp-question-subagent').find(({ event }) => event.type === 'form.created');
const INTERRUPTED = {
  ...readOpenCodeRecording('nested-subagents-interrupt')
    .find(({ event }) => event.type === 'session.execution.interrupted' && event.data.sessionID === OPENCODE_TEST_SESSION),
  gate: 'interrupt',
};
const LATE = 'opencode_write_settled_unawaited';
const LIMITS = { serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 2800, disposeTimeoutMs: 3600 };

async function reached(gate, label) {
  assert.equal(await Promise.race([gate.then(() => label), setTimeout(4500, 'pending', { ref: false })]), label);
}
const outcome = (work) => Promise.resolve(work).then((value) => value?.status ?? 'resolved', (error) => error.reasonCode ?? error.name);
const promptly = (work) => Promise.race([work, setTimeout(280, 'pending', { ref: false })]);
const report = (rows) => (row) => {
  if (row.reasonCode === LATE) rows.push([row.operation, row.outcome, row.status]);
};

async function fixture(mode, raw, scenario, options) {
  if (mode === 'spawned') return createOpenCodeHarness(scenario, {
    native: raw, options, driverConfiguration: { credentials: 'harness-login' },
  });
  const peer = await createOpenCodeAttachHarness(scenario, { options });
  if (!raw) return peer;
  const instance = await openCodeTestDriver(options).materialize({
    providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE,
    driverConfiguration: { server: { kind: 'attach', url: peer.server().url } },
  });
  return {
    ...peer,
    instance,
    resumeSession: () => instance.adapter.resumption.resumeSession({
      sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: peer.workspace,
      configuration: openCodeSelectedConfiguration(), binding: { conversationId: OPENCODE_TEST_SESSION },
    }),
    async dispose() {
      try { await instance.dispose(); } finally { await peer.dispose(); }
    },
  };
}

async function openedRequest(iterator) {
  for (;;) {
    const row = await iterator.next();
    assert.equal(row.done, false, 'the recording opens a live request');
    if (row.value.event?.type === 'request.opened') return row.value.event.payload.request;
  }
}

for (const raw of [false, true]) {
  const driver = raw ? 'raw' : 'validated';

  test(`${driver} readiness sends nothing before admission and lets an aborted caller leave a pending response`, async () => {
    const gate = fetchGate((path) => path === '/api/info', { answerFirst: true });
    const harness = await fixture('attached', raw, RECORDED, { limits: LIMITS, fetch: gate.fetch });
    const count = () => harness.requests().filter(({ path }) => path === '/api/info').length;
    try {
      const previous = count();
      assert.equal(await outcome(harness.instance.checkReadiness({ signal: AbortSignal.abort() })), 'AbortError');
      assert.equal(count(), previous);
      gate.arm();
      const controller = new AbortController();
      const read = outcome(harness.instance.checkReadiness({ signal: controller.signal }));
      await reached(gate.entered, 'the readiness request');
      controller.abort();
      assert.equal(await promptly(read), 'AbortError');
      gate.release();
      assert.equal(await outcome(harness.instance.checkReadiness()), 'ready');
    } finally {
      gate.release();
      await harness.dispose();
    }
  });

  for (const port of ['configuration', 'input capability', 'authentication state']) {
    test(`${driver} ${port} aborts independently of its spawned catalog probe shutdown`, async () => {
      const harness = await fixture('spawned', raw, { ...RECORDED, shutdownDelayMs: 650 },
        { limits: { ...LIMITS, terminationGraceMs: 1300 } });
      const { instance } = harness;
      const read = (signal) => port === 'configuration' ? instance.configuration.listConfiguration({ signal })
        : port === 'input capability' ? instance.configuration.readInputCapability({ ...raw && { declared: instance.capabilities.input }, signal })
          : instance.authenticationState.read({ signal });
      try {
        const before = harness.requests().filter(({ kind }) => kind === 'launch').length;
        assert.equal(await outcome(read(AbortSignal.abort())), 'AbortError');
        assert.equal(harness.requests().filter(({ kind }) => kind === 'launch').length, before);
        const controller = new AbortController();
        const pending = outcome(read(controller.signal));
        await until(() => harness.requests().some(({ kind }) => kind === 'stopping'), 'the catalog probe stopping');
        controller.abort();
        assert.equal(await promptly(pending), 'AbortError');
        await harness.instance.dispose();
      } finally {
        await harness.dispose();
      }
    });
  }

  test(`${driver} compaction caller aborts while an output callback is pending`, async () => {
    const harness = await fixture('attached', raw, { ...RECORDED, events: ['compaction'] }, { limits: LIMITS });
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const controller = new AbortController();
    try {
      const session = await harness.resumeSession();
      const result = invoke(session, () => { entered.resolve(); return release.promise; }, controller.signal).catch((failure) => failure);
      await reached(entered.promise, 'compaction output');
      controller.abort();
      const failure = await promptly(result);
      if (raw) assert.equal(failure, controller.signal.reason);
      else {
        assert.equal(failure?.name, 'AgentProviderDelegatedOperationError');
        assert.equal(failure?.cause, controller.signal.reason);
      }
    } finally {
      release.resolve();
      await harness.dispose();
    }
  });

  for (const departing of ['first', 'second']) {
    test(`${driver} concurrent closes have independent waits when the ${departing} caller aborts`, async () => {
      const gate = fetchGate((path, method) => method === 'POST' && path === SESSION_PATH + '/agent', { answerFirst: true });
      const harness = await fixture('attached', raw, RECORDED, { limits: LIMITS, fetch: gate.fetch });
      try {
        const session = await harness.resumeSession();
        assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
        gate.arm();
        const controller = new AbortController();
        const close = (caller) => outcome(session.close({ reason: 'shutdown', ...(caller === departing ? { signal: controller.signal } : {}) }));
        const first = close('first');
        await reached(gate.entered, 'the pending restore');
        const second = close('second');
        controller.abort();
        const [leaving, staying] = departing === 'first' ? [first, second] : [second, first];
        assert.equal(await promptly(leaving), 'AbortError');
        assert.equal(await promptly(staying), 'pending');
        gate.release();
        assert.equal(await staying, 'resolved');
      } finally {
        gate.release();
        await harness.dispose();
      }
    });
  }

  for (const operation of ['session.create', 'session.fork', 'session.update', 'credential.remove']) {
    for (const joined of [false, true]) {
      test(`${driver} ${operation} settles after its caller leaves (disposal joined: ${joined})`, async () => {
        const late = [];
        const catalogs = JSON.parse(await readFile(openCodeRecordingPath('catalogs'), 'utf8'));
        const integrations = { ...catalogs.integrations, data: catalogs.integrations.data.map((integration) => ({
          ...integration, connections: integration.id === 'openai'
            ? [{ type: 'credential', id: 'cred_openai_key', label: 'OpenAI', method: 'key' }] : [],
        })) };
        const target = {
          'session.create': ['/api/session', 'POST'],
          'session.fork': [SESSION_PATH + '/fork', 'POST'],
          'session.update': ['/api/session/ses_forked00000001', 'PATCH'],
          'credential.remove': ['/api/credential/cred_openai_key', 'DELETE'],
        }[operation];
        const gate = fetchGate((path, method) => path === target[0] && method === target[1], { answerFirst: true });
        const harness = await fixture('attached', raw, { ...RECORDED, events: [], integrations,
          forkSessionId: 'ses_forked00000001', messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_turn_one', type: 'user' }] } }, {
          limits: LIMITS, fetch: gate.fetch, onDiagnostic: report(late),
          sessionMarker: { write: () => ({ owner: 'application' }), check() {} },
        });
        let disposal;
        try {
          const controller = new AbortController();
          const { adapter } = harness.instance;
          const opening = { sessionId: 'session:opening', workingDirectory: harness.workspace, configuration: openCodeSelectedConfiguration(),
            signal: controller.signal, onBindingCreated() {} };
          gate.arm();
          const result = outcome(operation === 'credential.remove' ? adapter.authentication.signOut({ signal: controller.signal })
            : operation === 'session.create' ? adapter.createSession(opening)
              : adapter.branching.branchSession({ ...opening, source: { sessionId: OPENCODE_TEST_SESSION_ID,
                binding: { conversationId: OPENCODE_TEST_SESSION }, throughTurn: { turnId: 'turn:one', historyAnchor: 'msg_turn_one' } } }));
          await reached(gate.entered, 'the native write');
          if (joined) disposal = outcome(harness.instance.dispose());
          controller.abort();
          assert.ok(['AbortError', 'accepted', 'opencode_server_start_aborted'].includes(await promptly(result)));
          if (joined) assert.equal(await promptly(disposal), 'pending');
          gate.release();
          // The fork OpenCode answered while the branch's caller still waited is that caller's too (review 54 A). Disposal
          // only waits for these writes, never joining them as its own cleanup, so a caller that leaves keeps its reports
          // whatever disposal does (the 10:25 ruling and its 10:55 clarification).
          const answeredBefore = operation === 'session.update' ? [['session.fork', 'answered']] : [];
          const expected = [...answeredBefore, [operation, 'answered']];
          if (joined) assert.equal(await disposal, 'resolved');
          await until(() => late.length === expected.length, 'the late write reports');
          await setImmediate();
          assert.deepEqual(late.map(([name, decision]) => [name, decision]), expected);
        } finally {
          gate.release();
          await disposal;
          await harness.dispose();
        }
      });
    }
  }

  test(`${driver} turn reader aborts after acknowledgement at a native permission`, async () => {
    const events = [...TURN.slice(0, TURN.indexOf(PERMISSION) + 1), INTERRUPTED];
    const harness = await fixture('attached', raw, { ...RECORDED, events: [events], replies: { [PERMISSION.event.data.id]: 'slow' } }, { limits: LIMITS });
    let closing;
    try {
      const session = await harness.resumeSession();
      const controller = new AbortController();
      const iterator = session.startTurn({ ...openCodeTurn('Observe'), signal: controller.signal }).outputs[Symbol.asyncIterator]();
      await openedRequest(iterator);
      const afterAbort = [];
      const next = (async () => {
        for (;;) {
          const row = await iterator.next();
          if (row.done) return 'done';
          if (controller.signal.aborted) afterAbort.push(row.value.event?.type);
        }
      })().catch((error) => error.name);
      controller.abort();
      assert.equal(await promptly(next), 'AbortError');
      assert.deepEqual(afterAbort, []);
      closing = session.close({ reason: 'shutdown' });
    } finally {
      await closing;
      await harness.dispose();
    }
  });

  for (const first of ['close', 'dispose', 'neither']) {
    test(`${driver} ${first} ownership of the interrupt already dispatched by turn teardown`, async () => {
      const late = [];
      const gate = fetchGate((path, method) => method === 'POST' && path.endsWith('/interrupt'), { answerFirst: true });
      const events = [...TURN.slice(1, 6), INTERRUPTED];
      const harness = await fixture('attached', raw, {
        ...RECORDED, events: [events], admissionResponses: { prompt: { delayMs: 700 } },
      }, { limits: LIMITS, fetch: gate.fetch, onDiagnostic: report(late) });
      const cleanups = [];
      try {
        const session = await harness.resumeSession();
        const controller = new AbortController();
        const iterator = session.startTurn({ ...openCodeTurn('Observe'), signal: controller.signal }).outputs[Symbol.asyncIterator]();
        const read = outcome(iterator.next());
        const sent = (suffix) => harness.requests().filter((request) => request.method === 'POST' && request.path === SESSION_PATH + suffix);
        await until(() => sent('/prompt').length === 1, 'the admitted prompt');
        gate.arm();
        controller.abort();
        assert.equal(await promptly(read), 'AbortError');
        await reached(gate.entered, 'the dispatched interrupt');
        const close = () => outcome(session.close({ reason: 'shutdown' }));
        const dispose = () => outcome(harness.instance.dispose());
        if (first !== 'neither') {
          cleanups.push(...(first === 'close' ? [close(), dispose()] : [dispose(), close()]));
          assert.equal(await promptly(Promise.race(cleanups)), 'pending');
        }
        gate.release();
        assert.deepEqual(await Promise.all(cleanups), cleanups.map(() => 'resolved'));
        if (first === 'neither') await until(() => late.some(([operation]) => operation === 'session.interrupt'), 'the departed interrupt report');
        await setImmediate();
        assert.equal(sent('/interrupt').length, 1);
        assert.deepEqual(late.filter(([operation]) => operation === 'session.interrupt'),
          first === 'neither' ? [['session.interrupt', 'answered', 200]] : []);
      } finally {
        gate.release();
        await Promise.allSettled(cleanups);
        await harness.dispose();
      }
    });
  }

  for (const operation of ['permission.reply', 'form.reply', 'form.cancel']) {
    for (const first of ['close', 'dispose']) {
      test(`${driver} ${operation} caller aborts independently during ${first} and its join`, async () => {
        const permission = operation === 'permission.reply';
        const native = permission ? PERMISSION : FORM;
        const path = permission ? '/permission/' : '/form/';
        const gate = fetchGate((url, method) => url.includes(path) && method !== 'GET', { answerFirst: true });
        const late = [];
        const events = [...openCodeSyntheticTurn([native]).slice(0, -1), INTERRUPTED];
        const harness = await fixture('attached', raw, { ...RECORDED, events: [events] }, {
          limits: LIMITS, fetch: gate.fetch, onDiagnostic: report(late),
        });
        const cleanups = [];
        try {
          const session = await harness.resumeSession();
          const turn = session.startTurn(openCodeTurn('Observe'));
          const request = await openedRequest(turn.outputs[Symbol.asyncIterator]());
          const resolution = permission ? select(request, 'once') : {
            requestKind: 'elicitation', requestId: request.requestId,
            ...(operation === 'form.cancel' ? { disposition: 'canceled' } : {
              disposition: 'answered',
              answers: request.fields.map((field) => field.kind === 'single_select'
                ? { fieldId: field.fieldId, kind: field.kind, value: field.options[0].value }
                : { fieldId: field.fieldId, kind: 'text', value: 'Red' }),
            }),
          };
          gate.arm();
          const controller = new AbortController();
          const reply = outcome(turn.resolveRequest({ resolution, signal: controller.signal }));
          assert.equal(await Promise.race([gate.entered.then(() => 'sent'), reply]), 'sent');
          const close = () => outcome(session.close({ reason: 'shutdown' }));
          const dispose = () => outcome(harness.instance.dispose());
          cleanups.push(...(first === 'close' ? [close(), dispose()] : [dispose(), close()]));
          controller.abort();
          assert.equal(await promptly(reply), 'delivery_uncertain');
          assert.equal(await promptly(Promise.race(cleanups)), 'pending');
          gate.release();
          assert.deepEqual(await Promise.all(cleanups), ['resolved', 'resolved']);
          // Close and disposal wait for an answer already on its way and never send it again, so they only watch it: its
          // caller left on its own and keeps its one report (the 10:25 ruling and its 10:55 clarification).
          await until(() => late.some(([name]) => name === operation), 'the departed answer reported');
          await setImmediate();
          assert.deepEqual(late.filter(([name]) => name === operation).map(([name]) => name), [operation]);
        } finally {
          gate.release();
          await Promise.allSettled(cleanups);
          await harness.dispose();
        }
      });
    }
  }

  test(`${driver} close caller leaves a held restore while disposal remains joined`, async () => {
    const late = [];
    const gate = fetchGate((path, method) => path === SESSION_PATH + '/agent' && method === 'POST', { answerFirst: true });
    const harness = await fixture('attached', raw, RECORDED, { limits: LIMITS, fetch: gate.fetch, onDiagnostic: report(late) });
    let disposal;
    try {
      const session = await harness.resumeSession();
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      const controller = new AbortController();
      gate.arm();
      const close = outcome(session.close({ reason: 'shutdown', signal: controller.signal }));
      await reached(gate.entered, 'the dispatched restore');
      disposal = outcome(harness.instance.dispose());
      controller.abort();
      assert.equal(await promptly(close), 'AbortError');
      assert.equal(await promptly(disposal), 'pending');
      gate.release();
      assert.equal(await disposal, 'resolved');
      assert.deepEqual(late, []);
    } finally {
      gate.release();
      await disposal;
      await harness.dispose();
    }
  });

  for (const mode of ['attached', 'spawned']) {
    test(`${driver} ${mode} sign-in aborts while recovering an accepted OAuth start with no reply`, async () => {
      const late = [];
      const harness = await fixture(mode, raw, {
        events: ['native-turn'], oauth: { [METHOD_ID]: { dropStart: true } },
        ...(mode === 'attached' ? { infoDelayMs: 550 } : { shutdownDelayMs: 550 }),
      }, { limits: { ...LIMITS, terminationGraceMs: 1100 }, onDiagnostic: report(late) });
      try {
        const controller = new AbortController();
        const auth = harness.instance.adapter.authentication;
        const output = auth.start({ ...LOGIN, signal: controller.signal })[Symbol.asyncIterator]();
        const next = output.next().then((row) => row.value?.progress.status ?? 'done', (error) => error.name);
        await until(() => {
          const requests = harness.requests();
          const sent = requests.findIndex((row) => row.method === 'POST' && row.path.endsWith('/connect/oauth'));
          return sent >= 0 && requests.slice(sent + 1).some((row) => mode === 'attached' ? row.path === '/api/info' : row.kind === 'stopping');
        }, 'recovery after the OAuth POST');
        const returned = outcome(output.return());
        controller.abort();
        assert.equal(await promptly(next), 'AbortError');
        assert.ok(['AbortError', 'resolved'].includes(await promptly(returned)), 'public return also leaves promptly');
        if (mode === 'attached') {
          await harness.server().stop();
          await harness.restartServer();
          await auth.cancel({ attemptId: LOGIN.attemptId });
        }
        await until(() => late.length > 0, 'the late OAuth start report');
        assert.deepEqual(late, [['integration.connect.oauth', mode === 'attached' ? 'decided' : 'unanswered', undefined]]);
      } finally {
        await harness.dispose();
      }
    });

    for (const phase of ['unread', 'cancel-left', 'cancel-waiting']) {
      test(`${driver} ${mode} sign-in publishes the canceled attempt only once (${phase})`, async () => {
        const late = [];
        const harness = await fixture(mode, raw, {
          events: ['native-turn'], oauth: { [METHOD_ID]: { polls: 100, outcome: 'complete' } },
        }, { limits: LIMITS, onDiagnostic: report(late) });
        const auth = harness.instance.adapter.authentication;
        const output = auth.start(LOGIN)[Symbol.asyncIterator]();
        try {
          if (phase !== 'unread') assert.equal((await output.next()).value.progress.status, 'awaiting_user');
          const controller = new AbortController();
          const cancel = auth.cancel({ attemptId: LOGIN.attemptId, signal: controller.signal });
          if (phase !== 'cancel-waiting') controller.abort();
          const receipt = await cancel;
          const terminal = await output.next();
          assert.equal(terminal.done, phase === 'unread');
          assert.equal((await output.next()).done, true);
          const oauth = harness.requests().filter((row) => row.path?.includes('/connect/oauth'));
          assert.deepEqual({
            receipt: receipt.status, terminal: terminal.value?.progress.status,
            starts: oauth.filter(({ method }) => method === 'POST').length,
            cancels: oauth.filter(({ method }) => method === 'DELETE').length,
            late,
          }, phase === 'unread'
            ? { receipt: 'canceled', terminal: undefined, starts: 0, cancels: 0, late: [] }
            // A waiting cancel caller gets OpenCode's confirmed cancel; one that left gets `accepted`. The reader alone gets the outcome.
            : { receipt: phase === 'cancel-waiting' ? 'canceled' : 'accepted', terminal: 'canceled', starts: 1, cancels: 1, late: [] });
        } finally {
          await output.return();
          await harness.dispose();
        }
      });
    }
  }

  test(`${driver} disposal continues to owe an unanswered OAuth start while its attached peer serves`, async () => {
    const harness = await fixture('attached', raw, { events: [], oauth: { [METHOD_ID]: { dropStart: true } } },
      { limits: { ...LIMITS, disposeTimeoutMs: 500 } });
    const auth = harness.instance.adapter.authentication;
    const peerIdentity = async () => (await fetch(harness.server().url + '/api/info')).json();
    const failure = (error) => [error.message, error.owed];
    try {
      const original = await peerIdentity();
      const reader = auth.start(LOGIN)[Symbol.asyncIterator]();
      await assert.rejects(reader.next(), { reasonCode: 'opencode_login_start_unconfirmed' });
      for (const attempt of ['first', 'retry']) {
        assert.deepEqual(await Promise.resolve(harness.instance.dispose()).then(() => 'resolved', failure),
          ['opencode_instance_dispose_deadline_exceeded', ['integration.connect.oauth']], attempt);
        assert.deepEqual(await peerIdentity(), original);
      }
    } finally {
      await harness.dispose().catch((error) => {
        assert.deepEqual(failure(error), ['opencode_instance_dispose_deadline_exceeded', ['integration.connect.oauth']]);
      });
    }
  });

  for (const leaves of [false, true]) {
    test(`${driver} expiry cancellation keeps the reader's ownership through the native response (leaves: ${leaves})`, async () => {
      const late = [];
      const gate = fetchGate((path, method) => method === 'DELETE' && path.includes('/connect/oauth/'), { answerFirst: true });
      const harness = await fixture('attached', raw, { events: [], oauth: { [METHOD_ID]: { polls: 9999, outcome: 'complete' } } },
        { limits: { ...LIMITS, loginPollIntervalMs: 30 }, fetch: gate.fetch, onDiagnostic: report(late) });
      const controller = new AbortController();
      const auth = harness.instance.adapter.authentication;
      const reader = auth.start({ ...LOGIN, deadlineAt: new Date(Date.now() + 1000).toISOString(), signal: controller.signal })[Symbol.asyncIterator]();
      try {
        assert.equal((await reader.next()).value.progress.status, 'awaiting_user');
        gate.arm();
        const terminal = reader.next().then((row) => row.value?.progress.status, (error) => error.name);
        await reached(gate.entered, 'the native expiry DELETE');
        if (leaves) {
          controller.abort();
          assert.equal(await promptly(terminal), 'AbortError');
        }
        gate.release();
        assert.equal(await terminal, leaves ? 'AbortError' : 'expired');
        if (leaves) await until(() => late.length === 1, 'the cancellation report');
        else assert.equal((await reader.next()).done, true);
        assert.deepEqual(late, leaves ? [['integration.oauth.cancel', 'answered', 204]] : []);
      } finally {
        gate.release();
        await reader.return().catch(() => undefined);
        await harness.dispose();
      }
    });
  }
}

test('an attached restore applied before a connection reset remains unconfirmed and owed', async () => {
  const reports = [];
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, resetAgentWrites: [1] }, {
    options: { limits: { ...LIMITS, closeTimeoutMs: 550, disposeTimeoutMs: 650 }, onDiagnostic: (row) => reports.push(row.reasonCode) },
  });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    const failure = await session.close({ reason: 'idle' }).then(() => undefined, (error) => error);
    // The restore's own read may finish after close's deadline.
    await setTimeout(2400);
    const response = await fetch(harness.server().url + SESSION_PATH);
    assert.deepEqual({
      reasonCode: failure?.reasonCode, owed: failure?.owed,
      agent: (await response.json()).data.agent,
      diagnostics: reports.filter((code) => code === 'opencode_settings_not_restored' || code === 'opencode_setting_unconfirmed'),
    }, {
      reasonCode: 'opencode_close_deadline_exceeded', owed: ['session.switchAgent'],
      agent: 'build', diagnostics: ['opencode_setting_unconfirmed'],
    });
  } finally {
    await harness.dispose().catch(() => undefined);
  }
});

for (const raw of [false, true]) {
  for (const mode of ['throw', 'reject']) {
    test(`${raw ? 'raw' : 'validated'} session marker ${mode} refuses admission`, async () => {
      const refusal = new Error('Application refused the marker');
      const harness = await createOpenCodeHarness(RECORDED, { native: raw, options: {
        sessionMarker: {
          write: () => ({ owner: 'application' }),
          check(metadata) {
            assert.deepEqual(metadata, { owner: 'application' });
            if (mode === 'throw') throw refusal;
            return Promise.reject(refusal);
          },
        },
      } });
      try {
        await assert.rejects(Promise.resolve(harness.instance.adapter.createSession({
          sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
          configuration: openCodeSelectedConfiguration(), onBindingCreated() {},
        })), (error) => error.reasonCode === 'opencode_session_marker_refused' && error.cause === refusal);
      } finally {
        await harness.dispose();
      }
    });

    test(`${raw ? 'raw' : 'validated'} stderr observer ${mode} is reported and the server still runs`, async () => {
      const messages = [];
      const reports = [];
      const harness = await createOpenCodeHarness({ ...RECORDED, stderr: 'scripted stderr line\n' }, { native: raw, options: {
        stderr(chunk) {
          messages.push(Buffer.from(chunk).toString());
          if (mode === 'throw') throw new Error('Application did not read stderr');
          return Promise.reject(new Error('Application did not read stderr'));
        },
        onDiagnostic({ reasonCode }) { if (reasonCode === 'opencode_application_callback_failed') reports.push(reasonCode); },
      } });
      try {
        const session = await harness.resumeSession();
        assert.equal(session.binding.conversationId, OPENCODE_TEST_SESSION);
        await session.close({ reason: 'shutdown' });
        await until(() => reports.length > 0 && reports.length === messages.length, 'the stderr callback failures');
        assert.match(messages.join(''), /scripted stderr line/u);
        assert.deepEqual(reports, messages.map(() => 'opencode_application_callback_failed'));
      } finally {
        await harness.dispose();
      }
    });
  }

  test(`${raw ? 'raw' : 'validated'} session binding observer can reject without failing the native session`, async () => {
    const reports = [];
    const harness = await createOpenCodeHarness(RECORDED, { native: raw, options: {
      onDiagnostic: (row) => reports.push(row.reasonCode),
    } });
    try {
      const notified = [];
      const session = await harness.instance.adapter.createSession({
        sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace, configuration: openCodeSelectedConfiguration(),
        async onBindingCreated(binding) {
          notified.push(binding.conversationId);
          await readFile(join(harness.workspace, 'missing-application-state'));
        },
      });
      await until(() => reports.includes('opencode_application_callback_failed'), 'the callback failure diagnostic');
      assert.deepEqual(notified, [session.binding.conversationId]);
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      assert.deepEqual(reports.filter((code) => code === 'opencode_application_callback_failed'), ['opencode_application_callback_failed']);
      await session.close({ reason: 'shutdown' });
    } finally {
      await harness.dispose();
    }
  });
}
