import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { setTimeout as delay } from 'node:timers/promises';
import { createOpenCodeAttachHarness } from './support/attachHarness.ts';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, runOpenCodeTurn, until } from './support/harness.ts';
import { direct, invoke, RECORDED, SESSION_PATH } from './support/lifecycleScene.ts';
import { attachedScene, nativeFetch, outcomeOf, routeOf, selectTriage, triageWrite } from './support/writeScene.ts';
import { readOpenCodeRecording } from '../src/testing/index.ts';

const limits = { serverStartTimeoutMs: 1500, requestTimeoutMs: 1000, closeTimeoutMs: 550, disposeTimeoutMs: 900, terminationGraceMs: 100 };
const beforeRelease = (p) => Promise.race([p, delay(300, 'pending')]);
function tapSse(response, seen, eventType) {
  const decoder = new TextDecoder();
  let text = '';
  return new Response(response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      text += decoder.decode(chunk, { stream: true });
      controller.enqueue(chunk);
      if (text.includes(eventType)) seen.resolve();
    },
  })), { status: response.status, headers: response.headers });
}

for (const mode of ['registry deadline', 'direct deadline', 'answer before deadline', 'sole disposal']) {
  test(`an attached close reports only an interrupt it leaves owed (${mode})`, { timeout: 10000 }, async () => {
    const started = Promise.withResolvers();
    const terminal = Promise.withResolvers();
    const heldStatus = Promise.withResolvers();
    const release = Promise.withResolvers();
    const reported = Promise.withResolvers();
    const reports = [];
    let sends = 0;
    const recordedEnd = readOpenCodeRecording('nested-subagents-interrupt').find(({ event }) => event?.type === 'session.execution.interrupted').event;
    const events = openCodeSyntheticTurn([{ event: { type: 'session.text.started',
      data: { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_close_interrupt', ordinal: 0 } } }]);
    events[events.length - 1] = { gate: 'interrupt', event: { ...recordedEnd, data: { ...recordedEnd.data, sessionID: OPENCODE_TEST_SESSION } } };
    const disposal = mode === 'sole disposal';
    const timely = mode === 'answer before deadline' || disposal;
    const scenario = { ...RECORDED, events: [events] };
    const options = {
      limits: { ...limits, ...(disposal ? { closeTimeoutMs: 650, disposeTimeoutMs: 4000 }
        : { closeTimeoutMs: timely ? 2500 : limits.closeTimeoutMs }) },
      onDiagnostic({ reasonCode, operation, outcome }) {
        if (reasonCode === 'opencode_write_settled_unawaited' && operation === 'session.interrupt') {
          reports.push(outcome);
          reported.resolve(outcome);
        }
      },
      async fetch(url, init) {
        const response = await nativeFetch(url, init);
        const route = routeOf(url, init);
        if (route === 'GET /api/event') return tapSse(response, terminal, 'session.execution.interrupted');
        if (route === `POST ${SESSION_PATH}/interrupt`) {
          sends++;
          heldStatus.resolve(response.status);
          await release.promise;
        }
        return response;
      },
    };
    const harness = mode === 'direct deadline' || disposal
      ? await direct('attached', scenario, options) : await createOpenCodeAttachHarness(scenario, { options });
    try {
      const session = await harness.resumeSession();
      const turn = (async () => {
        for await (const { event } of session.startTurn(openCodeTurn('Observe')).outputs) {
          if (event?.type === 'item.started') started.resolve();
          if (event?.type === 'turn.completed') return event.payload.outcome;
        }
        return 'closed reader';
      })().catch((error) => { if (error.name === 'AbortError') return 'closed reader'; throw error; });
      await started.promise;
      const close = () => Promise.resolve(session.close({ reason: 'shutdown' }));
      const first = disposal ? harness.dispose() : close();
      const owed = timely ? first : assert.rejects(first, { reasonCode: 'opencode_close_deadline_exceeded', owed: ['session.interrupt'] });
      assert.equal(await heldStatus.promise, 200);
      await terminal.promise;
      if (!timely) await owed;
      if (disposal) assert.equal(await Promise.race([outcomeOf(first), delay(950, 'still waiting')]), 'still waiting',
        'public disposal still awaits the interrupt after its internal close deadline');
      assert.deepEqual(reports, []);
      release.resolve();
      await owed;
      assert.equal(await beforeRelease(reported.promise), timely ? 'pending' : 'answered');
      if (!disposal) {
        await close();
        await harness.dispose();
      }
      assert.ok(['canceled', 'closed reader'].includes(await turn));
      assert.deepEqual(reports, timely ? [] : ['answered']);
      assert.equal(sends, 1);
    } finally {
      release.resolve();
      await harness.dispose().catch(() => undefined);
    }
  });
}

test('an interrupt first dispatched after disposal returns still reports that operation’s settlement', { timeout: 12000 }, async () => {
  const started = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reported = Promise.withResolvers();
  const writes = [];
  const reports = [];
  const end = readOpenCodeRecording('nested-subagents-interrupt').find(({ event }) => event?.type === 'session.execution.interrupted').event;
  const events = openCodeSyntheticTurn([{ event: { type: 'session.text.started',
    data: { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_late_cleanup', ordinal: 0 } } }]);
  events[events.length - 1] = { gate: 'interrupt', event: { ...end, data: { ...end.data, sessionID: OPENCODE_TEST_SESSION } } };
  let disposing = false;
  const peer = await createOpenCodeAttachHarness({ ...RECORDED, events: [events] }, { options: {
    limits: { ...limits, closeTimeoutMs: 3800, disposeTimeoutMs: 400 },
    onDiagnostic({ reasonCode, operation, outcome, status }) {
      if (reasonCode === 'opencode_write_settled_unawaited' && operation === 'session.interrupt') {
        reports.push([outcome, status]);
        reported.resolve();
      }
    },
    async fetch(url, init) {
      const route = routeOf(url, init);
      const response = await nativeFetch(url, init);
      if (disposing && route === 'GET /api/session/active') {
        reading.resolve();
        await release.promise;
      }
      if (route === `POST ${SESSION_PATH}/interrupt`) writes.push(response.status);
      return response;
    },
  } });
  try {
    const session = await peer.resumeSession();
    const output = (async () => {
      for await (const { event } of session.startTurn(openCodeTurn('Observe')).outputs) {
        if (event?.type === 'item.started') started.resolve();
      }
    })().catch(() => undefined);
    await started.promise;
    disposing = true;
    const first = outcomeOf(peer.instance.dispose());
    await reading.promise;
    assert.equal(await first, 'opencode_instance_dispose_deadline_exceeded');
    assert.deepEqual(writes, []);
    release.resolve();
    await output;
    // No retry is waiting for this reply when the first disposal's interrupt settles.
    await beforeRelease(reported.promise);
    assert.deepEqual(writes, [200]);
    assert.deepEqual(reports, [['answered', 200]]);
    assert.equal(await outcomeOf(peer.instance.dispose()), 'resolved');
    assert.deepEqual(reports, [['answered', 200]]);
  } finally {
    release.resolve();
    await peer.dispose().catch(() => undefined);
  }
});

for (const stage of ['headers', 'body']) test(`a completed prompt publishes before HTTP ${stage} release`, { timeout: 10000 }, async () => {
  const terminal = Promise.withResolvers();
  const release = Promise.withResolvers();
  const peer = await createOpenCodeAttachHarness({ ...RECORDED, events: [readOpenCodeRecording('image-and-skill')] }, { options: {
    limits,
    async fetch(url, init) {
      const response = await nativeFetch(url, init);
      if (routeOf(url, init) === 'GET /api/event') return tapSse(response, terminal, 'session.execution.succeeded');
      if (routeOf(url, init) === 'POST ' + SESSION_PATH + '/prompt') {
        if (stage === 'headers') await release.promise;
        else return new Response(response.body.pipeThrough(new TransformStream({
          async transform(chunk, controller) { await release.promise; controller.enqueue(chunk); },
        })), { status: response.status, headers: response.headers });
      }
      return response;
    },
  } });
  try {
    const session = await peer.resumeSession();
    const output = session.startTurn(openCodeTurn('Observe')).outputs[Symbol.asyncIterator]();
    const started = output.next();
    await terminal.promise;
    const early = await beforeRelease(started.then(({ value }) => value.event.type));
    assert.equal(early, 'turn.started');
    while (!(await output.next()).done) {}
    assert.equal(await beforeRelease(Promise.resolve(session.close({ reason: 'shutdown' })).then(() => 'closed')), 'closed');
  } finally {
    release.resolve();
    await peer.dispose().catch(() => undefined);
  }
});

test('a competing attached client native prompt cannot settle our reset prompt', { timeout: 10000 }, async () => {
  const admitted = Promise.withResolvers();
  const terminal = Promise.withResolvers();
  const reports = [];
  const peer = await createOpenCodeAttachHarness({ ...RECORDED, events: [readOpenCodeRecording('image-and-skill')] }, { options: {
    limits,
    onDiagnostic: ({ reasonCode, operation, outcome }) => {
      if (reasonCode === 'opencode_write_settled_unawaited') reports.push({ operation, outcome });
    },
    async fetch(url, init) {
      const route = routeOf(url, init);
      if (route === 'POST ' + SESSION_PATH + '/prompt') {
        admitted.resolve();
        await terminal.promise;
        throw new TypeError('connection reset before submitting A');
      }
      const response = await nativeFetch(url, init);
      return route === 'GET /api/event' ? tapSse(response, terminal, 'session.execution.succeeded') : response;
    },
  } });
  const caller = new AbortController();
  try {
    const session = await peer.resumeSession();
    const observed = (async () => {
      for await (const { event } of session.startTurn({ ...openCodeTurn('Application A'), signal: caller.signal }).outputs) {
        if (event?.type === 'turn.completed') return event.payload.outcome;
      }
    })().catch((error) => error.name);
    await admitted.promise;
    const other = new URL(SESSION_PATH + '/prompt', peer.server().url);
    other.searchParams.set('location[directory]', peer.workspace);
    const response = await nativeFetch(other, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Application B', delivery: 'steer' }) });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    await terminal.promise;
    const outcome = await beforeRelease(observed);
    caller.abort();
    await observed;
    assert.notEqual(outcome, 'completed', JSON.stringify(reports));
    assert.ok(!reports.some(({ operation, outcome }) => operation === 'session.prompt' && outcome === 'decided'), JSON.stringify(reports));
  } finally {
    caller.abort();
    terminal.resolve();
    await peer.dispose().catch(() => undefined);
  }
});

test('a recorded completion with no matching metadata on either read-back leaves the prompt owed', { timeout: 10000 }, async () => {
  const delivered = Promise.withResolvers();
  const peer = await createOpenCodeAttachHarness({ ...RECORDED, events: [readOpenCodeRecording('image-and-skill')] }, { options: {
    limits,
    async fetch(url, init) {
      const route = routeOf(url, init);
      const response = await nativeFetch(url, init);
      if (route === 'POST ' + SESSION_PATH + '/prompt') {
        await response.arrayBuffer();
        throw new TypeError('connection reset after native admission');
      }
      if (route === 'GET ' + SESSION_PATH + '/inbox') return Response.json({ data: [] });
      if (route.startsWith('GET ' + SESSION_PATH + '/message/') && response.ok) {
        const { data } = await response.json();
        if (data.type === 'user') delivered.resolve();
        delete data.metadata;
        return Response.json({ data });
      }
      return response;
    },
  } });
  const caller = new AbortController();
  try {
    const session = await peer.resumeSession();
    const observed = [];
    const reading = outcomeOf((async () => {
      for await (const { event } of session.startTurn({ ...openCodeTurn('Observe'), signal: caller.signal }).outputs) observed.push(event?.type);
    })());
    await delivered.promise;
    caller.abort();
    await reading;
    const error = await Promise.resolve(session.close({ reason: 'shutdown' })).then(() => ({}), (cause) => cause);
    assert.deepEqual(error.owed, ['session.prompt']);
    assert.ok(!observed.includes('turn.started'));
  } finally {
    caller.abort();
    await peer.dispose().catch(() => undefined);
  }
});

test('a reset prompt with no enqueued entry stays owed at close', { timeout: 10000 }, async () => {
  const reset = Promise.withResolvers();
  const peer = await createOpenCodeAttachHarness(RECORDED, { options: {
    limits,
    async fetch(url, init) {
      if (routeOf(url, init) === 'POST ' + SESSION_PATH + '/prompt') {
        reset.resolve();
        throw new TypeError('connection reset before admitting the prompt');
      }
      return nativeFetch(url, init);
    },
  } });
  const caller = new AbortController();
  try {
    const session = await peer.resumeSession();
    const reading = outcomeOf((async () => {
      for await (const _ of session.startTurn({ ...openCodeTurn('Observe'), signal: caller.signal }).outputs) {}
    })());
    await reset.promise;
    caller.abort();
    const closed = await Promise.resolve(session.close({ reason: 'shutdown' })).then(() => ({}), (error) => error);
    assert.ok(closed.owed?.includes('session.prompt'), JSON.stringify({ message: closed.message, owed: closed.owed }));
    await reading;
  } finally {
    caller.abort();
    await peer.dispose().catch(() => undefined);
  }
});

test('a raw public selection callback that throws does not cancel OpenCode configuration', { timeout: 10000 }, async () => {
  const reports = [];
  const harness = await direct('spawned', RECORDED, { limits, onDiagnostic: ({ reasonCode }) => reports.push(reasonCode) });
  try {
    const session = await harness.resumeSession();
    const result = await outcomeOf(session.configuration.applyConfigurationSelection({
      onProviderExecutionStarted() { throw new Error('application callback intentionally failed'); },
      selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'triage' } },
    }));
    assert.deepEqual({ result, reports: reports.filter((code) => code === 'opencode_application_callback_failed') },
      { result: 'completed', reports: ['opencode_application_callback_failed'] });
  } finally {
    await harness.dispose();
  }
});

test('compaction waits for a pending application start callback before returning', { timeout: 10000 }, async () => {
  const callback = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const published = Promise.withResolvers();
  const harness = await direct('spawned', { ...RECORDED, events: [readOpenCodeRecording('compaction')] }, {
    limits,
    async fetch(url, init) {
      const response = await nativeFetch(url, init);
      return routeOf(url, init) === 'GET /api/event' ? tapSse(response, published, 'session.execution.succeeded') : response;
    },
  });
  try {
    const session = await harness.resumeSession();
    const compacting = outcomeOf(invoke(session, 'compact-session', () => { entered.resolve(); return callback.promise; }));
    await Promise.all([entered.promise, published.promise]);
    const early = await beforeRelease(compacting);
    callback.resolve();
    assert.equal(await compacting, 'completed');
    assert.equal(early, 'pending');
  } finally {
    callback.resolve();
    await harness.dispose();
  }
});

test('the second successful switch to triage is not evidence that the first reset switch took effect', { timeout: 10000 }, async () => {
  const reports = [];
  let writes = 0;
  let superseded = 0;
  const scene = await attachedScene({
    limits,
    onDiagnostic: ({ reasonCode, operation, outcome }) => {
      if (reasonCode === 'opencode_setting_write_superseded') superseded++;
      if (reasonCode === 'opencode_write_settled_unawaited') reports.push({ operation, outcome });
    },
    async fetch(url, init) {
      if (triageWrite(url, init) && ++writes === 1) throw new TypeError('reset before the first write reached OpenCode');
      return nativeFetch(url, init);
    },
  });
  try {
    const session = await scene.resume();
    assert.equal(await outcomeOf(selectTriage(session)), 'failed');
    assert.equal(await outcomeOf(selectTriage(session)), 'completed');
    await delay(400);
    const closed = await Promise.resolve(session.close({ reason: 'shutdown' })).then(() => ({}), (error) => error);
    assert.deepEqual({ writes, superseded, reported: reports.filter(({ operation }) => operation === 'session.switchAgent'), owed: closed.owed },
      { writes: 2, superseded: 1, reported: [], owed: ['session.switchAgent'] });
  } finally {
    await scene.instance.dispose().catch(() => undefined);
    await scene.peer.dispose().catch(() => undefined);
  }
});

test('two reset writes of the same value on a spawned server cannot decide each other', { timeout: 10000 }, async () => {
  const outcomes = [];
  const warnings = [];
  let first;
  let writes = 0;
  const scene = await direct('spawned', RECORDED, {
    limits,
    onDiagnostic: ({ reasonCode, operation, outcome }) => {
      if (reasonCode === 'opencode_write_settled_unawaited' && operation === 'session.switchAgent') outcomes.push(outcome);
      if (reasonCode === 'opencode_setting_write_superseded') warnings.push(reasonCode);
    },
    async fetch(url, init) {
      if (!triageWrite(url, init)) return nativeFetch(url, init);
      if (++writes === 1) first = () => nativeFetch(url, init);
      else await (await first()).arrayBuffer();
      throw new TypeError('reset before the settings reply');
    },
  });
  try {
    const session = await scene.resumeSession();
    assert.equal(await outcomeOf(selectTriage(session)), 'failed');
    assert.equal(await outcomeOf(selectTriage(session)), 'failed');
    assert.equal(writes, 2);
    assert.deepEqual(warnings, ['opencode_setting_write_superseded']);
    assert.deepEqual(outcomes, [], 'neither write proved the other applied');
    await session.close({ reason: 'shutdown' });
    assert.deepEqual(outcomes, [], 'close observes both writes through the process exit');
  } finally {
    await scene.dispose().catch(() => undefined);
  }
});

for (const port of ['validated', 'raw']) {
  for (const kind of ['prompt', 'compact']) {
    for (const cut of ['waiting through reset', 'aborted before HTTP answer', 'aborted before reset', 'aborted after reset']) {
      test(`the ${port} ${kind} attributes admission when its caller is ${cut}`, { timeout: 14_000 }, async () => {
        const [nativeReply, releaseEvents, reported] = Array.from({ length: 3 }, () => Promise.withResolvers());
        const path = `${SESSION_PATH}/${kind}`;
        const operation = `session.${kind}`;
        const abort = cut !== 'waiting through reset';
        const reset = cut !== 'aborted before HTTP answer';
        const beforeReply = cut.startsWith('aborted before');
        const controller = new AbortController();
        const reports = [];
        const events = [];
        let armed = false;
        const scenario = { ...RECORDED, events: [readOpenCodeRecording(kind === 'prompt' ? 'image-and-skill' : 'compaction')],
          admissionResponses: { [kind]: { reset, ...(beforeReply ? { delayMs: 1250 } : {}) } } };
        const options = {
          limits: { ...limits, requestTimeoutMs: 2400, closeTimeoutMs: 3000, disposeTimeoutMs: 4000 },
          onDiagnostic(entry) {
            if (entry.reasonCode === 'opencode_write_settled_unawaited' && entry.operation === operation) {
              reports.push([entry.outcome, entry.status]);
              reported.resolve();
            }
          },
          async fetch(url, init) {
            const route = routeOf(url, init);
            if (route === `POST ${path}`) {
              return nativeFetch(url, init).then((response) => {
                nativeReply.resolve('answered');
                return response;
              }, (error) => {
                nativeReply.resolve('reset');
                throw error;
              });
            }
            const response = await nativeFetch(url, init);
            if (route !== 'GET /api/event') return response;
            return new Response(response.body.pipeThrough(new TransformStream({
              async transform(chunk, stream) {
                if (armed) await releaseEvents.promise;
                stream.enqueue(chunk);
              },
            })), { status: response.status, headers: response.headers });
          },
        };
        const peer = port === 'raw' ? await direct('attached', scenario, options) : await createOpenCodeAttachHarness(scenario, { options });
        const sent = () => peer.requests().filter((entry) => entry.method === 'POST' && entry.path === path);
        try {
          const session = await peer.resumeSession();
          armed = true;
          const result = (async () => {
            if (kind === 'compact') return (await invoke(session, 'compact-session', undefined, controller.signal)).status;
            let outcome;
            for await (const { event } of session.startTurn({ ...openCodeTurn('Observe'), signal: controller.signal }).outputs) {
              events.push(event?.type);
              if (event?.type === 'turn.completed') outcome = event.payload.outcome;
            }
            return outcome;
          })().catch((error) => error.name);
          if (beforeReply) await until(() => sent().length === 1, `native ${kind} POST`);
          else assert.equal(await nativeReply.promise, 'reset');
          if (abort) {
            controller.abort();
            const canceled = port === 'validated' && kind === 'compact' ? 'AgentProviderDelegatedOperationError' : 'AbortError';
            assert.equal(await Promise.race([result, delay(450, 'still waiting')]), canceled);
            assert.deepEqual(events, []);
          }
          assert.deepEqual(reports, []);
          assert.equal(await nativeReply.promise, reset ? 'reset' : 'answered');
          releaseEvents.resolve();
          if (abort) await reported.promise;
          else assert.equal(await result, 'completed');
          await session.close({ reason: 'shutdown' });
          assert.equal(sent().length, 1);
          assert.deepEqual(reports, abort ? [reset ? ['decided', undefined] : ['answered', 200]] : []);
        } finally {
          controller.abort();
          releaseEvents.resolve();
          await peer.dispose().catch(() => undefined);
        }
      });
    }
  }
}

for (const first of ['prompt', 'compact']) {
  test(`two attached operations keep separate callers when ${first} leaves first`, { timeout: 14_000 }, async () => {
    const second = first === 'prompt' ? 'compact' : 'prompt';
    const compactSession = 'ses_round48_compaction';
    const promptRecording = readOpenCodeRecording('image-and-skill');
    const imageTurn = promptRecording.slice(0, promptRecording.findIndex((row) => row.event?.type === 'session.execution.succeeded') + 1);
    const compactEvents = readOpenCodeRecording('compaction').map((row) => row.event?.data.sessionID === OPENCODE_TEST_SESSION
      ? { ...row, event: { ...row.event, data: { ...row.event.data, sessionID: compactSession } } }
      : row);
    const controllers = { prompt: new AbortController(), compact: new AbortController() };
    const releaseEvents = Promise.withResolvers();
    const observed = [];
    let armed = false;
    const peer = await createOpenCodeAttachHarness({ ...RECORDED,
      sessions: { ...RECORDED.sessions, [compactSession]: { ...RECORDED.sessions[OPENCODE_TEST_SESSION], id: compactSession } },
      events: [imageTurn, compactEvents],
      admissionResponses: { prompt: { reset: true }, compact: { reset: true } },
    }, { options: {
      limits: { ...limits, requestTimeoutMs: 3000, closeTimeoutMs: 3000, disposeTimeoutMs: 4000 },
      onDiagnostic(entry) {
        if (entry.reasonCode === 'opencode_write_settled_unawaited' && ['session.prompt', 'session.compact'].includes(entry.operation)) {
          observed.push([entry.operation, entry.outcome]);
        }
      },
      async fetch(url, init) {
        const response = await nativeFetch(url, init);
        if (routeOf(url, init) !== 'GET /api/event') return response;
        return new Response(response.body.pipeThrough(new TransformStream({
          async transform(chunk, stream) {
            if (armed) await releaseEvents.promise;
            stream.enqueue(chunk);
          },
        })), { status: response.status, headers: response.headers });
      },
    } });
    try {
      const prompt = await peer.resumeSession();
      const compact = await peer.instance.adapter.resumption.resumeSession({
        sessionId: parseAgentSessionId('opencode-round48-compact'), workingDirectory: peer.workspace,
        configuration: openCodeSelectedConfiguration(), binding: { conversationId: compactSession },
      });
      armed = true;
      const results = {
        prompt: outcomeOf(runOpenCodeTurn(prompt, { ...openCodeTurn('Observe'), signal: controllers.prompt.signal })),
        compact: outcomeOf(invoke(compact, 'compact-session', undefined, controllers.compact.signal)),
      };
      const nativeWrites = () => peer.requests().filter(({ method, path }) => method === 'POST'
        && [`${SESSION_PATH}/prompt`, `/api/session/${compactSession}/compact`].includes(path));
      await until(() => nativeWrites().length === 2, 'both operations reached the attached server');
      controllers[first].abort();
      assert.notEqual(await beforeRelease(results[first]), 'pending');
      assert.equal(await beforeRelease(results[second]), 'pending');
      assert.deepEqual(observed, []);
      controllers[second].abort();
      assert.notEqual(await beforeRelease(results[second]), 'pending');
      releaseEvents.resolve();
      await until(() => observed.length >= 2, 'both writes settled');
      await Promise.all([prompt.close({ reason: 'shutdown' }), compact.close({ reason: 'shutdown' })]);
      assert.equal(nativeWrites().length, 2);
      assert.deepEqual(observed.sort(), [['session.compact', 'decided'], ['session.prompt', 'decided']]);
    } finally {
      for (const controller of Object.values(controllers)) controller.abort();
      releaseEvents.resolve();
      await peer.dispose().catch(() => undefined);
    }
  });
}

test('a longer copy of a rewritten terminal text publishes only the new suffix', { timeout: 10000 }, async () => {
  const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_rewrite', ordinal: 0 };
  const event = (phase, extra) => ({ event: { type: 'session.text.' + phase, data: { ...data, ...extra } } });
  const turn = openCodeSyntheticTurn([
    event('started', {}), event('delta', { delta: 'draft' }),
    event('ended', { text: 'final' }), event('ended', { text: 'final plus' }),
  ]);
  const harness = await createOpenCodeHarness({ events: [turn] });
  try {
    const outputs = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Observe'));
    const text = outputs.filter(({ type, payload }) => type === 'content.delta' && payload.streamKind === 'assistant_text')
      .map(({ payload }) => payload.delta);
    assert.equal(text.join(''), 'draftfinal plus');
  } finally {
    await harness.dispose();
  }
});

test('a rejected raw SPI compaction output callback leaves the native result intact', { timeout: 10000 }, async () => {
  const reports = [];
  const harness = await direct('spawned', { ...RECORDED, events: [readOpenCodeRecording('compaction')] }, {
    limits,
    onDiagnostic: ({ reasonCode }) => reports.push(reasonCode),
  });
  try {
    const session = await harness.resumeSession();
    const { invocation, observationTurnId } = await (async () => {
      const { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } = await import('@agen-ai/agent-protocol');
      return {
        invocation: { invocationId: parseAgentOperationInvocationId('raw-output'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('raw-output-observation'),
      };
    })();
    let calls = 0;
    const result = await outcomeOf(session.operations.invokeOperation({ invocation, observationTurnId,
      async onOutput() { calls += 1; throw new Error('application refused this output'); } }));
    // A failed callback still receives every later output, and each failure is reported once.
    assert.deepEqual({ result, calls, reports: reports.filter((code) => code === 'opencode_application_callback_failed') },
      { result: 'completed', calls: 3, reports: Array(3).fill('opencode_application_callback_failed') });
  } finally {
    await harness.dispose();
  }
});

for (const mode of ['held headers', 'held body', 'reset', 'reset then retry', 'reset then native no-op', 'caller abort']) {
  test(`a spawned root interrupt keeps its own native evidence (${mode})`, { timeout: 10000 }, async () => {
    const responseHeld = Promise.withResolvers();
    const retryHeld = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const delivered = Promise.withResolvers();
    const started = Promise.withResolvers();
    const late = Promise.withResolvers();
    const events = openCodeSyntheticTurn([]);
    const end = readOpenCodeRecording('nested-subagents-interrupt').find(({ event }) => event?.type === 'session.execution.interrupted');
    events[events.length - 1] = { gate: 'interrupt', event: { ...end.event, data: { ...end.event.data, sessionID: OPENCODE_TEST_SESSION } } };
    const resets = mode.startsWith('reset');
    const ambiguous = mode === 'reset then retry';
    const noop = mode === 'reset then native no-op';
    const aborts = mode === 'caller abort';
    const reports = [];
    let sends = 0;
    const harness = await direct('spawned', { ...RECORDED, events: [events], ...((resets || aborts) ? { interruptSettleMs: 800 } : {}),
      ...(ambiguous ? { exitWhenIdleMs: 600 } : {}) }, {
      limits,
      onDiagnostic: ({ reasonCode, operation, outcome }) => {
        if (reasonCode !== 'opencode_write_settled_unawaited' || operation !== 'session.interrupt') return;
        reports.push(outcome);
        if (reports.length === (ambiguous || noop ? 2 : 1)) late.resolve(outcome);
      },
      async fetch(url, init) {
        const route = routeOf(url, init);
        if (route === 'POST ' + SESSION_PATH + '/interrupt') {
          if (++sends > 1) {
            if (!noop) throw new TypeError('retry reset before reaching OpenCode');
            const response = await nativeFetch(url, init);
            retryHeld.resolve(response.status);
            await answer.promise;
            return response;
          }
          const response = await nativeFetch(url, init);
          responseHeld.resolve(response.status);
          if (resets) {
            await response.arrayBuffer();
            throw new TypeError('first reply reset after OpenCode handled the interrupt');
          }
          if (mode === 'held body') return new Response(response.body.pipeThrough(new TransformStream({
            async transform(chunk, controller) { await answer.promise; controller.enqueue(chunk); },
          })), { status: response.status, headers: response.headers });
          await answer.promise;
          return response;
        }
        const response = await nativeFetch(url, init);
        return route === 'GET /api/event' ? tapSse(response, delivered, 'session.inbox.delivered') : response;
      },
    });
    const caller = new AbortController();
    try {
      const session = await harness.resumeSession();
      const command = openCodeTurn('Observe');
      const turn = (async () => {
        let terminal;
        for await (const { event } of session.startTurn(command).outputs) {
          if (event?.type === 'turn.started') started.resolve();
          if (event?.type === 'turn.completed') terminal = event.payload.outcome;
        }
        return terminal;
      })();
      await Promise.all([started.promise, delivered.promise]);
      const interrupt = (signal) => outcomeOf(session.interruption.interruptTurn({ turnId: command.turnId, signal, reason: 'stop' }));
      const first = interrupt(caller.signal);
      assert.equal(await responseHeld.promise, 200);
      if (aborts) caller.abort();
      if (aborts || resets) assert.equal(await first, 'accepted');
      if (ambiguous) assert.equal(await interrupt(), 'accepted');
      const retry = noop ? interrupt() : undefined;
      if (retry) assert.equal(await retryHeld.promise, 200);
      assert.equal(await turn, 'canceled');
      if (ambiguous || noop) {
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(reports, [], 'the event alone cannot attribute either write');
        assert.equal(sends, 2);
        if (ambiguous) {
          // Let the peer exit while neither caller nor teardown is waiting on its two unresolved writes.
          await until(() => reports.length === 2, 'both unresolved interrupts were reported after peer exit');
          assert.deepEqual(reports, ['unanswered', 'unanswered']);
          return;
        }
        assert.equal(await beforeRelease(retry), 'accepted');
        answer.resolve();
      }
      if (aborts || resets) {
        if (noop) {
          await beforeRelease(late.promise);
          assert.deepEqual([...reports].sort(), ['answered', 'decided']);
        } else {
          assert.equal(await beforeRelease(late.promise), 'decided');
          assert.deepEqual(reports, ['decided']);
        }
      } else {
        assert.equal(await beforeRelease(first), 'completed');
        assert.deepEqual(reports, []);
      }
      assert.equal(sends, noop ? 2 : 1);
      await session.close({ reason: 'shutdown' });
    } finally {
      caller.abort();
      answer.resolve();
      await harness.dispose().catch(() => undefined);
    }
  });
}

for (const mode of ['identified before close', 'identified during close', 'withdrawal refused']) {
  test(`an attached close owns the identified reset steer (${mode})`, { timeout: 10000 }, async () => {
    const identifying = Promise.withResolvers();
    const releaseIdentity = Promise.withResolvers();
    const decided = Promise.withResolvers();
    const inboxId = 'msg_peer_steer';
    const inboxPath = SESSION_PATH + '/inbox';
    const withdrawal = inboxPath + '/' + inboxId;
    const withdrawals = [];
    const enqueue = readOpenCodeRecording('image-and-skill').find(({ event }) => event?.type === 'session.inbox.enqueued').event;
    const events = openCodeSyntheticTurn([{ event: { type: 'session.text.started',
      data: { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_steer_target', ordinal: 0 } } }]).slice(0, -1);
    events.push({ gate: 'steer', event: { ...enqueue, data: { ...enqueue.data, sessionID: OPENCODE_TEST_SESSION, inboxID: inboxId } } });
    const peer = await createOpenCodeAttachHarness({ ...RECORDED, steered: true, inboxCancelEvents: true, events: [events] }, { options: {
      limits: { ...limits, requestTimeoutMs: 2500, closeTimeoutMs: 2100, disposeTimeoutMs: 2900 },
      onDiagnostic: ({ reasonCode, operation, outcome }) => {
        if (reasonCode === 'opencode_write_settled_unawaited' && operation === 'session.prompt' && outcome === 'decided') decided.resolve();
      },
      async fetch(url, init) {
        const route = routeOf(url, init);
        if (route === 'DELETE ' + withdrawal) {
          withdrawals.push(new URL(url).pathname);
          if (mode === 'withdrawal refused' && withdrawals.length === 1) return Response.json({}, { status: 409 });
        }
        const response = await nativeFetch(url, init);
        if (route === 'POST ' + SESSION_PATH + '/prompt' && JSON.parse(init.body).delivery === 'steer') {
          await response.arrayBuffer();
          throw new TypeError('steer reply reset after OpenCode enqueued it');
        }
        if (route === 'GET ' + inboxPath) {
          identifying.resolve();
          await releaseIdentity.promise;
        }
        return response;
      },
    } });
    try {
      const session = await peer.resumeSession();
      const turn = session.startTurn(openCodeTurn('Observe'));
      const outputs = turn.outputs[Symbol.asyncIterator]();
      for (;;) {
        const { done, value } = await outputs.next();
        assert.equal(done, false);
        if (value.event?.type === 'item.started') break;
      }
      const steering = await session.steering.steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text: 'Queued instruction' }] });
      assert.equal(steering.status, 'delivery_uncertain');
      await identifying.promise;
      const inboxUrl = new URL(inboxPath, peer.server().url);
      inboxUrl.searchParams.set('location[directory]', peer.workspace);
      const pending = async () => (await (await nativeFetch(inboxUrl)).json()).data.map(({ id }) => id);
      assert.deepEqual(await pending(), [inboxId]);
      const close = () => outcomeOf(session.close({ reason: 'shutdown' }));
      let closing;
      if (mode === 'identified during close') {
        closing = close();
        assert.equal(await beforeRelease(closing), 'pending');
      }
      releaseIdentity.resolve();
      assert.equal(await beforeRelease(decided.promise.then(() => 'decided')), closing ? 'pending' : 'decided');
      if (mode === 'withdrawal refused') {
        assert.equal(await close(), 'opencode_inbox_cleanup_unconfirmed');
        assert.deepEqual(await pending(), [inboxId]);
      }
      assert.equal(await (closing ?? close()), 'resolved');
      assert.deepEqual(await pending(), []);
      assert.deepEqual(withdrawals, mode === 'withdrawal refused' ? [withdrawal, withdrawal] : [withdrawal]);
    } finally {
      releaseIdentity.resolve();
      await peer.dispose().catch(() => undefined);
    }
  });
}

test('the original turn ending cannot settle a reset steer that never reached OpenCode', { timeout: 10000 }, async () => {
  const delivered = Promise.withResolvers();
  const reports = [];
  const events = openCodeSyntheticTurn([]);
  events.splice(events.length - 1, 0, { pauseMs: 550 });
  const peer = await createOpenCodeAttachHarness({ ...RECORDED, events: [events] }, { options: {
    limits,
    onDiagnostic: ({ reasonCode, operation, outcome }) => {
      if (reasonCode === 'opencode_write_settled_unawaited') reports.push({ operation, outcome });
    },
    async fetch(url, init) {
      const route = routeOf(url, init);
      if (route === 'POST ' + SESSION_PATH + '/prompt' && JSON.parse(init.body).delivery === 'steer') {
        throw new TypeError('the steer request reset before reaching OpenCode');
      }
      const response = await nativeFetch(url, init);
      return route === 'GET /api/event' ? tapSse(response, delivered, 'session.inbox.delivered') : response;
    },
  } });
  try {
    const session = await peer.resumeSession();
    const command = openCodeTurn('Observe');
    const started = Promise.withResolvers();
    const turn = (async () => {
      let result;
      for await (const { event } of session.startTurn(command).outputs) {
        if (event?.type === 'turn.started') started.resolve();
        if (event?.type === 'turn.completed') result = event.payload.outcome;
      }
      return result;
    })();
    await Promise.all([started.promise, delivered.promise]);
    const steering = await session.steering.steerTurn({ turnId: command.turnId, parts: [{ type: 'text', text: 'Steer' }] });
    assert.equal(steering.status, 'delivery_uncertain');
    assert.equal(await turn, 'completed');
    const close = await Promise.resolve(session.close({ reason: 'shutdown' })).then(() => ({}), (error) => error);
    assert.deepEqual({ reports, owed: close.owed }, { reports: [], owed: ['session.prompt'] });
  } finally {
    await peer.dispose().catch(() => undefined);
  }
});

test('a peer interruption releases both attached callers before their own HTTP reply', { timeout: 10000 }, async () => {
  const sent = Promise.withResolvers();
  const send = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const answered = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const started = Promise.withResolvers();
  const reported = Promise.withResolvers();
  const reports = [];
  const events = openCodeSyntheticTurn([]);
  const end = readOpenCodeRecording('nested-subagents-interrupt').find(({ event }) => event?.type === 'session.execution.interrupted');
  events[events.length - 1] = { gate: 'interrupt', event: { ...end.event, data: { ...end.event.data, sessionID: OPENCODE_TEST_SESSION } } };
  const peer = await createOpenCodeAttachHarness({ ...RECORDED, events: [events], interruptSettleMs: 550 }, { options: {
    limits,
    onDiagnostic({ reasonCode, operation, outcome, status }) {
      if (reasonCode !== 'opencode_write_settled_unawaited' || operation !== 'session.interrupt') return;
      reports.push({ outcome, status });
      reported.resolve();
    },
    async fetch(url, init) {
      const route = routeOf(url, init);
      if (route === 'POST ' + SESSION_PATH + '/interrupt') {
        sent.resolve();
        await send.promise;
        const response = await nativeFetch(url, init);
        answered.resolve((await response.clone().json()).interrupted);
        await reply.promise;
        return response;
      }
      const response = await nativeFetch(url, init);
      return route === 'GET /api/event' ? tapSse(response, delivered, 'session.inbox.delivered') : response;
    },
  } });
  const callers = [new AbortController(), new AbortController()];
  try {
    const session = await peer.resumeSession();
    const command = openCodeTurn('Observe');
    const turn = (async () => {
      let terminal;
      for await (const { event } of session.startTurn(command).outputs) {
        if (event?.type === 'turn.started') started.resolve();
        if (event?.type === 'turn.completed') terminal = event.payload.outcome;
      }
      return terminal;
    })();
    await Promise.all([started.promise, delivered.promise]);
    const joined = Promise.all(callers.map(({ signal }) =>
      outcomeOf(session.interruption.interruptTurn({ turnId: command.turnId, signal, reason: 'user_requested' }))));
    assert.equal(await beforeRelease(sent.promise), undefined);
    const url = new URL(SESSION_PATH + '/interrupt', peer.server().url);
    url.searchParams.set('location[directory]', peer.workspace);
    const peerReply = await nativeFetch(url, { method: 'POST' });
    assert.equal((await peerReply.json()).interrupted, true);
    send.resolve();
    assert.equal(await beforeRelease(answered.promise), false);
    assert.equal(await turn, 'canceled');
    assert.deepEqual(await beforeRelease(joined), ['accepted', 'accepted']);
    assert.deepEqual(reports, []);
    callers.forEach((caller) => caller.abort());
    reply.resolve();
    assert.equal(await beforeRelease(reported.promise), undefined);
    await session.close({ reason: 'shutdown' });
    await peer.instance.dispose();
    assert.deepEqual(reports, [{ outcome: 'answered', status: 200 }]);
    assert.equal(peer.requests().filter(({ path }) => path === SESSION_PATH + '/interrupt').length, 2);
  } finally {
    callers.forEach((caller) => caller.abort());
    send.resolve();
    reply.resolve();
    await peer.dispose().catch(() => undefined);
  }
});
