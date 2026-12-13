import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseAgentApprovalOptionId, parseAgentRequestId, parseAgentOperationId, parseAgentOperationInvocationId,
  parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createCursorProviderDriver, type CursorProviderOptions, type CursorSdkModule } from '../src/node/index.js';
import { collect, definition, events, fakeKey, open, turn } from './support.js';
import { local } from './support/installed.js';

async function materialize(route: 'driver' | 'registry', options: CursorProviderOptions) {
  if (route === 'registry') {
    const { instance, registry } = await open(options);
    return { instance, dispose: () => registry.dispose() };
  }
  const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, ...options }).materialize(definition);
  return { instance, dispose: () => instance.dispose() };
}

const selection = { key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
  value: { fieldKind: 'single_select', optionId: 'enabled' } } as const;
const reload = {
  invocation: { invocationId: parseAgentOperationInvocationId('lifecycle:reload'),
    operationId: parseAgentOperationId('cursor-reload-settings'), expectedRevision: 1, values: [] },
  observationTurnId: parseAgentTurnId('lifecycle:reload'),
};

for (const route of ['driver', 'registry'] as const) {
  for (const failure of ['throw', 'reject'] as const) {
    test(`${route} preserves native results after application callback ${failure}`, async t => {
      const app = await local(t, async send => {
        await send({ type: 'text-delta', text: 'display-policy trigger' });
        await send({ type: 'tool-call-completed', callId: 'child-task', modelCallId: 'root-model', toolCall: {
          type: 'task', args: { description: 'Inspect child', prompt: 'Inspect fixture.' },
          result: { status: 'success', value: { agentId: 'native-child', isBackground: true, backgroundReason: 'unspecified' } },
        } });
      });
      const diagnostics: string[] = [];
      const error = new Error('fixture application callback failure');
      const fail = () => { if (failure === 'throw') throw error; return Promise.reject(error); };
      let displayCalled = false;
      const mcpCalled = Promise.withResolvers<unknown>();
      const native = await app.sdk();
      const sdk: CursorSdkModule = { ...native, Agent: { ...native.Agent, async create(options) {
        const callback = options.local?.onMcpAuthRequest;
        assert(callback);
        mcpCalled.resolve(callback({ serverName: 'fixture', toolCallId: 'fixture:auth' }).catch(cause => cause));
        return native.Agent.create(options);
      } } };
      const { instance, dispose } = await materialize(route, {
        sdk: async () => sdk, settingSources: [],
        onMcpAuthRequest: async () => fail(),
        displayPolicy(value) {
          if (value.includes('display-policy trigger') && !displayCalled) {
            displayCalled = true;
            throw error;
          }
          return value;
        },
        onDiagnostic({ fieldPath, reasonCode }) {
          if (reasonCode !== 'cursor_application_callback_failed') return;
          diagnostics.push(fieldPath ?? 'missing callback name');
          if (fieldPath === 'displayPolicy') return fail();
        },
      });
      try {
        const session = await instance.adapter.createSession({ ...app.input, onBindingCreated: fail });
        assert.equal(await mcpCalled.promise, undefined);
        const output = events(await collect(session.startTurn({ ...turn, onProviderExecutionStarted: fail }).outputs));
        assert.equal(output.findLast(event => event.type === 'turn.completed')?.payload.outcome, 'completed');
        const child = output.findLast(event => event.type === 'collaboration.updated');
        assert(child);
        assert.equal(session.collaboration.kind, 'supported');
        const status = await session.collaboration.controlCollaboration({
          control: { action: 'inspect', collaborationId: child.payload.node.collaborationId }, onProviderExecutionStarted: fail,
        });
        assert.equal(status.status, 'waiting');
        assert.equal(session.configuration.kind, 'selectable');
        assert.deepEqual(await session.configuration.applyConfigurationSelection({ selection, onProviderExecutionStarted: fail }), { status: 'completed' });
        assert.equal(session.operations.kind, 'supported');
        const receipt = await session.operations.invokeOperation({ ...reload, onProviderExecutionStarted: fail });
        assert.equal(receipt.status, 'completed');
        await tick();
        assert.deepEqual(diagnostics.sort(), ['displayPolicy', 'onBindingCreated', 'onDiagnostic', 'onMcpAuthRequest',
          'onProviderExecutionStarted', 'onProviderExecutionStarted', 'onProviderExecutionStarted', 'onProviderExecutionStarted']);
      } finally { await dispose(); }
    });
  }

  for (const operation of ['selection', 'reload'] as const) for (const waiter of ['waiting', 'departed'] as const) {
    test(`${route} reports a lost ${operation} acknowledgement as unconfirmed (${waiter})`, async t => {
      const app = await local(t, async () => {});
      const native = await app.sdk();
      const reset = Object.assign(new Error('fixture connection reset'), { code: 'ECONNRESET' });
      const hits: string[] = [];
      const applied = Promise.withResolvers<void>();
      const lost = Promise.withResolvers<void>();
      const dropReply = async () => {
        hits.push(operation);
        applied.resolve();
        await lost.promise;
        throw reset;
      };
      const candidates: (() => void | Promise<void>)[] = [];
      const sdk: CursorSdkModule = { ...native, Agent: {
        async create(options) {
          const agent = await native.Agent.create(options);
          if (operation === 'reload') {
            const reload = agent.reload?.bind(agent);
            assert(reload);
            assert(Reflect.set(agent, 'reload', async () => {
              await reload();
              await dropReply();
            }));
          }
          return agent;
        },
        async resume(id, options) {
          const candidate = await native.Agent.resume!(id, options);
          candidates.push(() => candidate[Symbol.asyncDispose]());
          return dropReply();
        },
      } };
      const diagnostics: string[] = [];
      const { instance, dispose } = await materialize(route, { sdk: async () => sdk, settingSources: [],
        onDiagnostic({ reasonCode }) { diagnostics.push(reasonCode); },
      });
      try {
        const session = await instance.adapter.createSession(app.input);
        await collect(session.startTurn(turn).outputs);
        assert.equal(session.configuration.kind, 'selectable');
        assert.equal(session.operations.kind, 'supported');
        const caller = new AbortController();
        const invoking = operation === 'reload' ? session.operations.invokeOperation({ ...reload, signal: caller.signal })
          : session.configuration.applyConfigurationSelection({ selection, signal: caller.signal });
        await applied.promise;
        if (waiter === 'departed') caller.abort();
        else lost.resolve();
        const receipt = await invoking;
        assert.equal(receipt.status, 'accepted');
        assert.equal(receipt.error, undefined);
        lost.resolve();
        await session.close({ reason: 'other' });
        await dispose();
        assert.deepEqual(hits, [operation]);
        assert.deepEqual(diagnostics.filter(code => code.startsWith('cursor_unawaited_')),
          waiter === 'departed' ? ['cursor_unawaited_call_unconfirmed'] : []);
      } finally {
        lost.resolve();
        await dispose();
        for (const cleanup of candidates) await cleanup();
      }
    });
  }

  test(`${route} aborts a reader after prompt acknowledgement while Cursor still owes cleanup`, async t => {
    const streaming = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const app = await local(t, async send => {
      await streaming.promise;
      await send({ type: 'tool-call-started', callId: 'fixture-read', modelCallId: 'fixture-model',
        toolCall: { type: 'read', args: { path: 'fixture.txt' } } });
      await finish.promise;
    });
    const native = await app.sdk();
    const sdk: CursorSdkModule = { ...native, Agent: { ...native.Agent, async create(options) {
      const agent = await native.Agent.create(options);
      const send = agent.send.bind(agent);
      const observed: typeof agent.send = async (...args) => {
        const run = await send(...args);
        acknowledged.resolve();
        return run;
      };
      assert(Reflect.set(agent, 'send', observed));
      return agent;
    } } };
    const { instance, dispose } = await materialize(route, { sdk: async () => sdk, settingSources: [] });
    const caller = new AbortController();
    try {
      const session = await instance.adapter.createSession(app.input);
      const iterator = session.startTurn({ ...turn, signal: caller.signal }).outputs[Symbol.asyncIterator]();
      const seen = (async () => {
        for (let row = await iterator.next(); !row.done; row = await iterator.next()) {
          if (row.value.kind === 'event' && row.value.event.type === 'item.started') return row.value.event.payload.itemKind;
        }
        return 'missing';
      })();
      await acknowledged.promise;
      streaming.resolve();
      assert.equal(await seen, 'dynamic_tool_call');
      const next = iterator.next().then(result => result.done ? 'done' : 'more output',
        (cause: unknown) => cause instanceof Error ? cause.name : 'unknown error');
      caller.abort();
      const close = Promise.resolve(session.close({ reason: 'other' }));
      let closed = false;
      void close.then(() => { closed = true; });
      assert.equal(await Promise.race([next, tick('reader pending')]), 'AbortError');
      assert.equal(closed, false);
      finish.resolve();
      await close;
    } finally { streaming.resolve(); finish.resolve(); await dispose(); }
  });

  for (const teardown of ['close', 'dispose'] as const) test(`${route} settles a headless reply independently of ${teardown}`, async t => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const app = await local(t, async () => { entered.resolve(); await finish.promise; });
    const { instance, dispose } = await materialize(route, { sdk: app.sdk, settingSources: [] });
    try {
      const session = await instance.adapter.createSession(app.input);
      const execution = session.startTurn(turn);
      const reading = collect(execution.outputs).catch(() => []);
      await entered.promise;
      assert.deepEqual(instance.capabilities.requests, { approval: { kind: 'unsupported' }, elicitation: { kind: 'unsupported' } });
      const caller = new AbortController();
      const reply = Promise.resolve(execution.resolveRequest({
        signal: caller.signal,
        resolution: { requestId: parseAgentRequestId('fixture:request'), requestKind: 'approval',
          disposition: 'selected', optionId: parseAgentApprovalOptionId('allow') },
      }));
      const close = Promise.resolve(teardown === 'close' ? session.close({ reason: 'other' }) : dispose());
      let closed = false;
      void close.then(() => { closed = true; });
      caller.abort();
      if (route === 'driver') {
        const result = await reply;
        assert.equal(result.status, 'rejected');
        assert.equal(result.error?.code, 'cursor_request_unanswerable');
      } else await assert.rejects(reply, { code: 'request_resolution_mismatch' });
      assert.equal(closed, false);
      finish.resolve();
      await Promise.all([close, reading]);
    } finally { finish.resolve(); await dispose(); }
  });
}
