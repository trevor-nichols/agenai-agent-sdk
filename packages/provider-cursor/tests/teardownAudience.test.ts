import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createCursorProviderDriver, type CursorProviderOptions } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, fakeKey, open, sessionInput, turn } from './support.js';
import { local } from './support/installed.js';
import { compatibility } from './support/recordings.js';

const routes = ['driver', 'registry'] as const;

async function materialize(route: typeof routes[number], options: CursorProviderOptions) {
  if (route === 'registry') {
    const { instance, registry } = await open({ credentials: { apiKey: fakeKey }, settingSources: [], ...options });
    return { instance, dispose: () => registry.dispose() };
  }
  const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, settingSources: [], ...options }).materialize(definition);
  return { instance, dispose: () => instance.dispose() };
}

for (const route of routes) {
  test(`${route} an idle turn reader returns while the caller signal is live`, async t => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const app = await local(t, async () => { entered.resolve(); await release.promise; });
    const { instance, dispose } = await materialize(route, { sdk: app.sdk });
    try {
      const session = await instance.adapter.createSession(app.input);
      const caller = new AbortController();
      const reader = session.startTurn({ ...turn, signal: caller.signal }).outputs[Symbol.asyncIterator]();
      assert.equal((await reader.next()).done, false);
      await entered.promise;
      const done = { done: true, value: undefined };
      assert.deepEqual(await Promise.race([reader.return?.(), tick('pending')]), done);
      assert.equal(caller.signal.aborted, false);
      assert.deepEqual(await reader.next(), done);
    } finally { release.resolve(); await dispose(); }
  });

  test(`${route} close receives the archive acknowledgement it joins`, { timeout: 10_000 }, async t => {
    const timeline: string[] = [];
    const entered = Promise.withResolvers<void>();
    const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }));
    const sdk = await app.sdk();
    const archive = sdk.Agent.archive;
    assert(archive);
    const { instance, dispose } = await materialize(route, {
      sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, archive(id) {
        const work = archive(id);
        timeline.push('archive sent');
        entered.resolve();
        return work.then(answer => { timeline.push('archive acknowledged'); return answer; });
      } } }),
      onDiagnostic({ fieldPath, reasonCode }) {
        if (fieldPath === 'Agent.archive' && reasonCode.startsWith('cursor_unawaited_call_')) timeline.push(reasonCode);
      },
    });
    try {
      const session = await instance.adapter.createSession(app.input);
      await collect(session.startTurn(turn).outputs);
      assert.equal(session.operations.kind, 'supported');
      const invocationId = parseAgentOperationInvocationId('archive:close');
      const receipt = session.operations.invokeOperation({
        invocation: { invocationId, operationId: parseAgentOperationId('cursor-archive'), expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('archive:close-observation'),
      });
      await entered.promise;
      assert.deepEqual(timeline, ['archive sent']);
      const closed = await session.close({ reason: 'other' });
      timeline.push('close returned');
      assert.deepEqual(await receipt, { invocationId, status: 'accepted' });
      assert.deepEqual(closed, route === 'driver' ? { cleanup: 'completed' } : undefined);
      assert.equal((await app.platform.getAgent(session.binding.conversationId)).archived, true);
      assert.deepEqual(timeline, ['archive sent', 'archive acknowledged', 'close returned']);
    } finally { await dispose(); }
  });

  test(`${route} a close caller that leaves before the archive it joins answers is owed the late outcome`, { timeout: 10_000 }, async t => {
    const late: string[] = [];
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }));
    const sdk = await app.sdk();
    const archive = sdk.Agent.archive;
    assert(archive);
    const { instance, dispose } = await materialize(route, {
      sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async archive(id) {
        entered.resolve();
        await answer.promise;
        return archive(id);
      } } }),
      onDiagnostic({ fieldPath, reasonCode }) {
        if (fieldPath === 'Agent.archive' && reasonCode.startsWith('cursor_unawaited_call_')) late.push(reasonCode);
      },
    });
    try {
      const session = await instance.adapter.createSession(app.input);
      await collect(session.startTurn(turn).outputs);
      assert.equal(session.operations.kind, 'supported');
      const invocationId = parseAgentOperationInvocationId('archive:left');
      const receipt = session.operations.invokeOperation({
        invocation: { invocationId, operationId: parseAgentOperationId('cursor-archive'), expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('archive:left-observation'),
      });
      await entered.promise;
      const caller = new AbortController();
      const closing = Promise.resolve(session.close({ reason: 'other', signal: caller.signal })).then(result => result, (error: Error) => error.name);
      await tick();
      caller.abort();
      assert.deepEqual(await closing, route === 'driver' ? { cleanup: 'owed' } : 'AbortError');
      assert.deepEqual(await receipt, { invocationId, status: 'accepted' });
      assert.deepEqual(late, []);
      answer.resolve();
      await dispose();
      assert.deepEqual(late, ['cursor_unawaited_call_completed']);
    } finally { answer.resolve(); await dispose(); }
  });

  test(`${route} close receives the summarize settlement it joins`, { timeout: 10_000 }, async t => {
    const timeline: string[] = [];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
      checkpoint: true,
      async summarize(send) {
        await send({ type: 'summary-started' });
        started.resolve();
        await release.promise;
        await send({ type: 'summary', summary: 'Offline summary' });
        await send({ type: 'summary-completed' });
      },
    });
    const { instance, dispose } = await materialize(route, {
      sdk: app.sdk,
      onDiagnostic({ fieldPath, reasonCode }) {
        if (fieldPath === 'agent.summarize' && reasonCode.startsWith('cursor_unawaited_call_')) timeline.push(reasonCode);
      },
    });
    try {
      const session = await instance.adapter.createSession(app.input);
      await collect(session.startTurn(turn).outputs);
      assert.equal(session.operations.kind, 'supported');
      const invocationId = parseAgentOperationInvocationId('summary:close');
      const receipt = session.operations.invokeOperation({
        invocation: { invocationId, operationId: parseAgentOperationId('cursor-summarize'), expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('summary:close-observation'),
      });
      await started.promise;
      const closing = session.close({ reason: 'other' });
      release.resolve();
      const closed = await closing;
      timeline.push('close returned');
      assert.deepEqual(await receipt, { invocationId, status: 'accepted' });
      assert.deepEqual(closed, route === 'driver' ? { cleanup: 'completed' } : undefined);
      await tick();
      assert.deepEqual(timeline, ['close returned']);
    } finally { release.resolve(); await dispose(); }
  });

  for (const teardown of ['close', 'dispose'] as const) {
    // Close, and the raw driver's disposal, join the stop as their own cleanup while its interrupt caller still waits,
    // so the cancel is theirs once that caller aborts. The registry's disposal reaches Cursor's close only after this
    // job, when the interrupt caller has already left on its own: it keeps its one report.
    const ownReport = route === 'registry' && teardown === 'dispose' ? ['cursor_unawaited_call_completed'] : [];
    test(`${route} ${teardown} receives the cancel it joins after the interrupt caller aborts`, async t => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const app = await local(t, async send => {
        await send({ type: 'text-delta', text: 'ordinary output' });
        entered.resolve();
        await release.promise;
      });
      const diagnostics: string[] = [];
      const { instance, dispose } = await materialize(route, { sdk: app.sdk, onDiagnostic({ fieldPath, reasonCode }) {
        if (fieldPath === 'run.cancel') diagnostics.push(reasonCode);
      } });
      try {
        const session = await instance.adapter.createSession(app.input);
        const output = collect(session.startTurn(turn).outputs).catch((cause: unknown) => {
          if (route !== 'registry' || !(cause instanceof DOMException) || cause.name !== 'AbortError') throw cause;
        });
        await entered.promise;
        await tick();
        assert.equal(session.interruption.kind, 'supported');
        const caller = new AbortController();
        const interrupt = session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested', signal: caller.signal });
        const closing = Promise.resolve(teardown === 'close' ? session.close({ reason: 'other' }) : dispose());
        caller.abort();
        assert.deepEqual(await interrupt, { status: 'accepted' });
        release.resolve();
        const [closed] = await Promise.all([closing, output]);
        if (route === 'driver') assert.deepEqual(closed, { cleanup: 'completed' });
        assert.deepEqual(diagnostics, ownReport);
      } finally { release.resolve(); await dispose(); }
    });

    test(`${route} ${teardown} owns an interrupt answered before the run's next observation`, async () => {
      const sdk = createScriptedCursorSdk(compatibility);
      const running = Promise.withResolvers<void>();
      const observation = Promise.withResolvers<void>();
      const cancelSent = Promise.withResolvers<void>();
      const cancelAnswer = Promise.withResolvers<void>();
      const cancelAnswered = Promise.withResolvers<void>();
      const diagnostics: string[] = [];
      let cancels = 0;
      const { instance, dispose } = await materialize(route, {
        sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options) {
          const agent = await sdk.Agent.create(options);
          return { ...agent, async send(...args) {
            const run = await agent.send(...args);
            return { ...run,
              async *stream() { running.resolve(); await observation.promise; },
              async wait() { await observation.promise; return { id: compatibility.result.id, status: 'cancelled' }; },
              async cancel() {
                cancels++;
                cancelSent.resolve();
                await cancelAnswer.promise;
                cancelAnswered.resolve();
              },
            };
          } };
        } } }),
        onDiagnostic({ fieldPath, reasonCode }) { if (fieldPath === 'run.cancel') diagnostics.push(reasonCode); },
      });
      try {
        const session = await instance.adapter.createSession(sessionInput);
        const reader = collect(session.startTurn(turn).outputs);
        void reader.catch(() => undefined);
        await running.promise;
        assert.equal(session.interruption.kind, 'supported');
        const caller = new AbortController();
        const interrupt = session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested', signal: caller.signal });
        await cancelSent.promise;
        const closing = Promise.resolve(teardown === 'close' ? session.close({ reason: 'other' }) : dispose());
        caller.abort();
        assert.deepEqual(await interrupt, { status: 'accepted' });
        cancelAnswer.resolve();
        await cancelAnswered.promise;
        assert.equal(await Promise.race([closing, tick('pending')]), 'pending');
        assert.deepEqual(diagnostics, ownReport);
        observation.resolve();
        const closed = await closing;
        if (route === 'driver') assert.deepEqual(closed, { cleanup: 'completed' });
        assert.equal(cancels, 1);
        assert.deepEqual(diagnostics, ownReport);
      } finally { cancelAnswer.resolve(); observation.resolve(); await dispose(); }
    });
  }

  test(`${route} disposal receives a native opening already sent and closes its handle`, async t => {
    const app = await local(t, async () => {});
    const sdk = await app.sdk();
    const entered = Promise.withResolvers<void>();
    const diagnostics: string[] = [];
    let closed = 0;
    const create: typeof sdk.Agent.create = options => {
      const opening = sdk.Agent.create(options);
      entered.resolve();
      return opening.then(agent => {
        const disposeAgent = agent[Symbol.asyncDispose]?.bind(agent) ?? agent.close.bind(agent);
        assert(Reflect.set(agent, Symbol.asyncDispose, async () => { await disposeAgent(); closed++; }));
        return agent;
      });
    };
    const { instance, dispose } = await materialize(route, {
      sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, create } }),
      onDiagnostic({ fieldPath, reasonCode }) { if (fieldPath === 'Agent.create') diagnostics.push(reasonCode); },
    });
    try {
      const opening = Promise.resolve(instance.adapter.createSession(app.input));
      const rejected = assert.rejects(opening);
      await entered.promise;
      await dispose();
      await rejected;
      assert.equal(closed, 1);
      assert.deepEqual(diagnostics, []);
    } finally { await dispose(); }
  });
}

test('raw turn iterator return releases a pending next while the native executor still owns cleanup', async t => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const app = await local(t, async () => { entered.resolve(); await release.promise; });
  const { instance, dispose } = await materialize('driver', { sdk: app.sdk });
  try {
    const session = await instance.adapter.createSession(app.input);
    const reader = session.startTurn(turn).outputs[Symbol.asyncIterator]();
    assert.equal((await reader.next()).done, false);
    await entered.promise;
    const next = reader.next();
    const returned = reader.return?.();
    const done = { done: true, value: undefined };
    assert.deepEqual(await Promise.race([Promise.all([next, returned]), tick('pending')]), [done, done]);
    const close = Promise.resolve(session.close({ reason: 'other' }));
    assert.equal(await Promise.race([close, tick('pending')]), 'pending');
    release.resolve();
    assert.deepEqual(await close, { cleanup: 'completed' });
  } finally { release.resolve(); await dispose(); }
});
