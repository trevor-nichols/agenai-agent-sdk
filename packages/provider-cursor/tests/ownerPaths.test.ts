// ------------------------------------------------------------------------------------------------
//                ownerPaths.test.ts - Sent calls on paths no other behavioural test drives keep their operation's write
// ------------------------------------------------------------------------------------------------
// Review 53 C: a model parameter selection, and an unarchive or delete with no caller signal. Each sent call
// belongs to its own operation, so a caller leaving after Cursor has it gets `accepted` and one late report,
// and a close that joins it leaves the receipt `accepted` with nothing reported late.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { SDKModel } from '@cursor/sdk';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createCursorProviderDriver, type CursorProviderOptions } from '../src/node/index.js';
import { collect, definition, fakeKey, open, turn } from './support.js';
import { auto, local } from './support/installed.js';

async function onRoute(route: 'driver' | 'registry', options: CursorProviderOptions) {
  if (route === 'registry') { const { instance, registry } = await open(options); return { instance, dispose: () => registry.dispose() }; }
  const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, ...options }).materialize(definition);
  return { instance, dispose: () => instance.dispose() };
}
const recorder = (diagnostics: string[]): Pick<CursorProviderOptions, 'onDiagnostic'> => ({
  onDiagnostic({ reasonCode, fieldPath }) { if (/^cursor_(unawaited|application)_/u.test(reasonCode)) diagnostics.push(`${reasonCode} ${fieldPath}`); },
});
// Cursor's catalog carries per-model parameters, which the provider offers as `model-param.<id>` fields.
const thinking: SDKModel = { id: 'tern-2', displayName: 'Tern 2', parameters: [{ id: 'thinking', displayName: 'Thinking',
  values: [{ value: 'low', displayName: 'Low' }, { value: 'high', displayName: 'High' }] }] };

for (const route of ['driver', 'registry'] as const) {
  test(`${route} model parameter selection whose caller leaves after Cursor receives Agent.resume is accepted and reports once`, async t => {
    const diagnostics: string[] = [];
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }), [auto, thinking]);
    const sdk = await app.sdk();
    let holding = false;
    const { instance, dispose } = await onRoute(route, { settingSources: [], ...recorder(diagnostics),
      sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async resume(id, options) {
        if (holding) { entered.resolve(); await answer.promise; }
        return sdk.Agent.resume!(id, options);
      } } }) });
    try {
      const session = await instance.adapter.createSession(app.input);
      await collect(session.startTurn(turn).outputs);
      if (session.configuration.kind !== 'selectable') throw new Error('selectable configuration required');
      let catalog = await session.configuration.listConfiguration();
      const model = catalog.fields.find(({ key }) => key === 'model');
      if (model?.fieldKind !== 'single_select') throw new Error('model field required');
      assert.equal((await session.configuration.applyConfigurationSelection({ selection: { key: 'model',
        expectedCatalogRevision: catalog.revision, expectedFieldRevision: model.revision,
        value: { fieldKind: 'single_select', optionId: thinking.id } } })).status, 'completed');
      catalog = await session.configuration.listConfiguration();
      const field = catalog.fields.find(({ key }) => key === 'model-param.thinking');
      if (field?.fieldKind !== 'single_select') throw new Error(`parameter field required: ${catalog.fields.map(({ key }) => key)}`);
      const option = field.options.find(({ optionId }) => optionId !== field.currentValue && optionId !== 'default');
      assert(option, JSON.stringify(field.options));
      holding = true;
      const caller = new AbortController();
      const selecting = Promise.resolve(session.configuration.applyConfigurationSelection({ signal: caller.signal, selection: {
        key: field.key, expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision,
        value: { fieldKind: 'single_select', optionId: option.optionId },
      } }));
      await entered.promise;
      caller.abort();
      assert.deepEqual(await selecting, { status: 'accepted' });
      answer.resolve();
      await dispose();
      await tick();
      assert.deepEqual(diagnostics, ['cursor_unawaited_call_completed Agent.resume']);
    } finally { answer.resolve(); await dispose(); }
  });

  for (const action of ['unarchive', 'delete'] as const) {
    test(`${route} ${action} without a caller signal stays accepted when close joins its sent Agent.${action}`, async t => {
      const diagnostics: string[] = [];
      const entered = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const app = await local(t, async send => send({ type: 'text-delta', text: 'checkpoint' }));
      const sdk = await app.sdk();
      const native = sdk.Agent[action];
      assert(native);
      const { instance, dispose } = await onRoute(route, { settingSources: [], ...recorder(diagnostics),
        sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async [action](id: string, options?: never) {
          entered.resolve();
          await answer.promise;
          return native.call(sdk.Agent, id, options);
        } } }) });
      try {
        const session = await instance.adapter.createSession(app.input);
        await collect(session.startTurn(turn).outputs);
        if (session.operations.kind !== 'supported') throw new Error('operations required');
        const invocationId = parseAgentOperationInvocationId(`${action}:unsignalled`);
        const receipt = Promise.resolve(session.operations.invokeOperation({
          invocation: { invocationId, operationId: parseAgentOperationId(`cursor-${action}`), expectedRevision: 1, values: [] },
          observationTurnId: parseAgentTurnId(`turn:${action}-unsignalled`) }));
        await entered.promise;
        const closing = Promise.resolve(session.close({ reason: 'other' }));
        answer.resolve();
        await closing;
        await tick();
        assert.deepEqual(await receipt, { invocationId, status: 'accepted' });
        assert.deepEqual(diagnostics, []);
      } finally { answer.resolve(); await dispose(); }
    });
  }
}
