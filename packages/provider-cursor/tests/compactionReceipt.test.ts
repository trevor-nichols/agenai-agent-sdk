// ------------------------------------------------------------------------------------------------
//                compactionReceipt.test.ts - Manual compaction publishes its usage, then returns its summary
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { AgentProviderContractError, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import { CURSOR_PROVIDER_KEY, CURSOR_RUN_SELECTION_SOURCE } from '../src/index.js';
import { createCursorProviderDriver, type CursorProviderDiagnostic } from '../src/node/index.js';
import { collect, definition, events, fakeKey, turn } from './support.js';
import { local } from './support/installed.js';

// Output after a caller left has no completion signal of its own, so a test waits for what it expects.
async function eventually(check: () => boolean) {
  for (let waited = 0; waited < 2_000 && !check(); waited += 5) await new Promise(resolve => setTimeout(resolve, 5));
}

test('manual compaction publishes the usage Cursor reports before it returns Cursor\'s summary as its text', { timeout: 10_000 }, async (t) => {
  const app = await local(t, async (send) => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
    checkpoint: true,
    async summarize(send) {
      await send({ type: 'summary-started' });
      await send({ type: 'summary', summary: '\n  # Retained summary\n\n' });
      await send({ type: 'turn-ended', usage: { inputTokens: 11, outputTokens: 7 } } as never);
      await send({ type: 'summary-completed' });
    },
  });
  const session = await app.instance.adapter.createSession(app.input);
  await collect(session.startTurn(turn).outputs);
  if (session.operations.kind !== 'supported') throw new Error('operations required');
  const outputs: AgentProviderOutput[] = [];
  let usageSettled = false;
  const receipt = await session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('compaction-usage'), operationId: parseAgentOperationId('cursor-summarize'),
      expectedRevision: 1, values: [] }, observationTurnId: turn.turnId,
    async onOutput(output) {
      outputs.push(output);
      if (output.kind === 'event' && output.event.type === 'usage.observed') {
        await new Promise((resolve) => setTimeout(resolve, 20));
        usageSettled = true;
      }
    },
  });
  assert(usageSettled);
  assert(!outputs.some(output => output.kind === 'event' && output.evidence?.source === CURSOR_RUN_SELECTION_SOURCE));
  const usage = events(outputs).flatMap((event) => event.type === 'usage.observed' ? [event.payload] : []);
  assert.deepEqual(usage.map(({ view, scope, measurement }) => [view.viewId, scope.kind,
    measurement.kind === 'delta' ? [measurement.counters.inputTokens, measurement.counters.outputTokens] : measurement.kind]),
  [['cursor-compaction', 'model_call', [
    { kind: 'at_least', value: 11, reasons: ['coverage_unknown'] }, { kind: 'at_least', value: 7, reasons: ['coverage_unknown'] }]]]);
  assert.deepEqual(receipt, { invocationId: 'compaction-usage', status: 'completed', outputText: '# Retained summary' });
});

for (const route of ['driver', 'registry'] as const) {
  for (const failure of ['throw', 'reject', 'contract error'] as const) {
    test(`a waiting ${route} summarize caller receives later output after its first callback fails (${failure})`, async (t) => {
      const diagnostics: string[] = [];
      const onDiagnostic = ({ reasonCode, fieldPath }: CursorProviderDiagnostic) => {
        if (['onOutput', 'agent.summarize', 'onProviderExecutionStarted'].includes(fieldPath ?? '')) diagnostics.push(reasonCode);
      };
      const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
        checkpoint: true, onDiagnostic,
        async summarize(send) {
          await send({ type: 'summary-started' });
          await send({ type: 'summary', summary: 'Offline summary' });
          await send({ type: 'summary-completed' });
        },
      });
      const instance = route === 'registry' ? app.instance : await createCursorProviderDriver({
        credentials: { apiKey: fakeKey }, sdk: app.sdk, settingSources: [], onDiagnostic,
      }).materialize(definition);
      try {
        const session = await instance.adapter.createSession(app.input);
        await collect(session.startTurn(turn).outputs);
        if (session.operations.kind !== 'supported') throw new Error('Expected summarize support');
        const invocationId = parseAgentOperationInvocationId(`summary:${failure}`);
        // An application error copying a runtime refusal's class, code and cause is still the application's.
        const error = failure === 'contract error' ? new AgentProviderContractError(CURSOR_PROVIDER_KEY, 'session_closed', 'fixture callback failed',
          { cause: new DOMException('The provider session was closed.', 'AbortError') }) : new Error('fixture output callback failed');
        const outputs: AgentProviderOutput[] = [];
        const receipt = session.operations.invokeOperation({
          invocation: { invocationId, operationId: parseAgentOperationId('cursor-summarize'), expectedRevision: 1, values: [] },
          observationTurnId: parseAgentTurnId('summary:observation'),
          ...(failure === 'contract error' ? { onProviderExecutionStarted() { throw error; } } : {}),
          onOutput(output) {
            outputs.push(output);
            if (outputs.length !== 1) return;
            if (failure !== 'reject') throw error;
            return Promise.reject(error);
          },
        });
        assert.deepEqual(await receipt, { invocationId, status: 'completed', outputText: 'Offline summary' });
        await session.close({ reason: 'other' });
        assert.deepEqual(events(outputs).map(event => event.type), ['item.started', 'item.completed', 'usage.observed']);
        assert.deepEqual(diagnostics, [...failure === 'contract error' ? ['cursor_application_callback_failed'] : [], 'cursor_application_output_failed']);
      } finally {
        if (route === 'driver') await instance.dispose();
      }
    });
  }

  for (const departure of ['abort', 'close then throw'] as const) {
    test(`${route} summarize distinguishes ${departure} from a refused output`, { timeout: 10_000 }, async t => {
      const received = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const reported = Promise.withResolvers<void>();
      const diagnostics: string[] = [];
      const onDiagnostic = ({ fieldPath, reasonCode }: CursorProviderDiagnostic) => {
        if (fieldPath === 'onOutput') {
          diagnostics.push(reasonCode);
          reported.resolve();
        }
      };
      const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
        checkpoint: true, onDiagnostic,
        async summarize(send) {
          await send({ type: 'summary-started' });
          await release.promise;
          await send({ type: 'summary', summary: 'Offline summary' });
          await send({ type: 'summary-completed' });
        },
      });
      const instance = route === 'registry' ? app.instance : await createCursorProviderDriver({
        credentials: { apiKey: fakeKey }, sdk: app.sdk, settingSources: [], onDiagnostic,
      }).materialize(definition);
      try {
        const session = await instance.adapter.createSession(app.input);
        await collect(session.startTurn(turn).outputs);
        assert.equal(session.operations.kind, 'supported');
        const caller = new AbortController();
        const outputs: AgentProviderOutput[] = [];
        const invocationId = parseAgentOperationInvocationId('summary:departed');
        const operation = Promise.resolve(session.operations.invokeOperation({
          invocation: { invocationId, operationId: parseAgentOperationId('cursor-summarize'), expectedRevision: 1, values: [] },
          observationTurnId: parseAgentTurnId('summary:departed-observation'),
          signal: caller.signal,
          async onOutput(output) {
            outputs.push(output);
            received.resolve();
            if (departure === 'close then throw' && outputs.length === 1) {
              const close = session.close({ reason: 'other' });
              release.resolve();
              await close;
              throw new Error('fixture callback failed after close');
            }
          },
        }));
        const receipt = departure === 'close then throw' && route === 'registry'
          ? assert.rejects(operation, { name: 'AbortError', message: 'The provider session was closed.' })
          : operation.then(result => assert.deepEqual(result, { invocationId, status: 'accepted' }));
        await received.promise;
        if (departure === 'abort') caller.abort();
        await receipt;
        release.resolve();
        if (departure === 'abort') await eventually(() => outputs.length >= 3);
        await session.close({ reason: 'other' });
        if (departure === 'close then throw') await reported.promise;
        // Both routes publish the canceled run's closing item and usage after the caller left. A registry close refuses
        // later output and completes the started item itself.
        const expected = route === 'registry' && departure === 'close then throw' ? ['item.started', 'item.completed']
          : ['item.started', 'item.completed', 'usage.observed'];
        await eventually(() => outputs.length >= expected.length);
        assert.deepEqual(events(outputs).map(event => event.type), expected);
        assert.deepEqual(diagnostics, departure === 'close then throw' ? ['cursor_application_output_failed'] : []);
      } finally {
        release.resolve();
        if (route === 'driver') await instance.dispose();
      }
    });
  }
}

// Checklist item 4: a caller's abort ends only its own wait. Cursor cancels the run, and both routes still publish
// the started item's completion and the run's usage through `onOutput`, while close settles without waiting for that
// callback.
for (const route of ['driver', 'registry'] as const) {
  test(`a ${route} summarize whose caller aborts publishes what its route accepts, and close settles while onOutput waits`, { timeout: 10_000 }, async t => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const diagnostics: string[] = [];
    const onDiagnostic = ({ reasonCode, fieldPath }: CursorProviderDiagnostic) => {
      if (fieldPath === 'onOutput' || fieldPath === 'agent.summarize') diagnostics.push(reasonCode);
    };
    const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
      checkpoint: true, onDiagnostic,
      async summarize(send) {
        await send({ type: 'summary-started' });
        await release.promise;
      },
    });
    const instance = route === 'registry' ? app.instance : await createCursorProviderDriver({
      credentials: { apiKey: fakeKey }, sdk: app.sdk, settingSources: [], onDiagnostic,
    }).materialize(definition);
    try {
      const session = await instance.adapter.createSession(app.input);
      await collect(session.startTurn(turn).outputs);
      assert.equal(session.operations.kind, 'supported');
      const caller = new AbortController();
      const outputs: AgentProviderOutput[] = [];
      const invocationId = parseAgentOperationInvocationId('summary:abandoned');
      const receipt = Promise.resolve(session.operations.invokeOperation({
        invocation: { invocationId, operationId: parseAgentOperationId('cursor-summarize'), expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('summary:abandoned-observation'),
        signal: caller.signal,
        async onOutput(output) {
          outputs.push(output);
          if (output.kind !== 'event') return;
          if (output.event.type === 'item.started') started.resolve();
          if (output.event.type === 'item.completed') await hold.promise;
        },
      }));
      await started.promise;
      caller.abort();
      assert.deepEqual(await receipt, { invocationId, status: 'accepted' });
      release.resolve();
      await eventually(() => diagnostics.includes('cursor_unawaited_call_canceled') && outputs.length >= (route === 'registry' ? 3 : 2));
      const closing = await session.close({ reason: 'other' });
      assert.deepEqual(closing, route === 'driver' ? { cleanup: 'completed' } : undefined);
      hold.resolve();
      if (route === 'driver') await eventually(() => outputs.length >= 3);
      const published = events(outputs);
      assert.deepEqual(published.map(event => event.type), ['item.started', 'item.completed', 'usage.observed']);
      const completion = published.find(event => event.type === 'item.completed');
      assert.deepEqual(completion?.type === 'item.completed' && [completion.payload.itemKind, completion.payload.status], ['context_compaction', 'canceled']);
      assert.deepEqual(diagnostics, ['cursor_unawaited_call_canceled']);
    } finally {
      release.resolve();
      hold.resolve();
      if (route === 'driver') await instance.dispose();
    }
  });
}

test('registry summarize keeps the close abort when its output callback starts close and returns normally', async t => {
  const diagnostics: string[] = [];
  const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
    checkpoint: true,
    onDiagnostic({ reasonCode, fieldPath }) {
      if (fieldPath === 'onOutput') diagnostics.push(reasonCode);
    },
    async summarize(send) {
      await send({ type: 'summary-started' });
      await send({ type: 'summary', summary: 'Offline summary' });
      await send({ type: 'summary-completed' });
    },
  });
  const session = await app.instance.adapter.createSession(app.input);
  await collect(session.startTurn(turn).outputs);
  assert.equal(session.operations.kind, 'supported');
  const outputs: AgentProviderOutput[] = [];
  let closing: ReturnType<typeof session.close> | undefined;
  await assert.rejects(Promise.resolve(session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('summary:close'), operationId: parseAgentOperationId('cursor-summarize'),
      expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('summary:close-observation'),
    onOutput(output) {
      outputs.push(output);
      closing ??= session.close({ reason: 'other' });
    },
  })), { name: 'AbortError', message: 'The provider session was closed.' });
  assert(closing);
  assert.equal(await closing, undefined);
  assert.deepEqual(events(outputs).map(event => event.type), ['item.started', 'item.completed']);
  assert.deepEqual(diagnostics, []);
});
