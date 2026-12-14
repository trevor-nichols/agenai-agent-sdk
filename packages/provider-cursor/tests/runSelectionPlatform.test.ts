// ------------------------------------------------------------------------------------------------
//                runSelectionPlatform.test.ts - Native primary model selection versus local executor input
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCursorRunSelection } from '@agen-ai/provider-cursor';
import type { ModelSelection } from '@cursor/sdk';
import { collect, turn } from './support.js';
import { installedCursorRelease } from './support/releaseRecords.js';
import { selectionPlatform } from './support/selectionPlatform.js';

type Platform = Awaited<ReturnType<typeof selectionPlatform>>;
type Session = Awaited<ReturnType<Platform['create']>>;

async function completed(app: Platform, session: Session, expected: ModelSelection) {
  const outputs = await collect(session.startTurn(turn).outputs);
  const { providerCatalog, ...operations } = app.calls;
  assert.ok(providerCatalog > 0);
  assert.deepEqual(operations, { create: 1, send: 1, acquire: 1, execute: 1, stream: 1, wait: 1 });
  assert.deepEqual(app.lookups, ['create', 'send']);
  const { executor, handle, result, sharedModel } = app.evidence;
  assert.ok(handle && result);
  assert.equal(handle.agentId, session.binding.conversationId);
  assert.ok(handle.id && handle.requestId);
  assert.equal(result.id, handle.id);
  assert.equal(result.requestId, handle.requestId);
  assert.equal(result.status, 'finished');
  assert.deepEqual(executor, expected);
  assert.deepEqual(handle.model, executor);
  assert.deepEqual(result.model, executor);
  // Both public surfaces currently share an object. They are not independent confirmations.
  assert.equal(sharedModel, true);
  const terminals = outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
    ? [{ outcome: output.event.payload.outcome, selection: parseCursorRunSelection(output.evidence) }] : []);
  assert.deepEqual(terminals, [{ outcome: 'completed', selection: {
    kind: 'reported', source: 'handle_and_result', agentId: handle.agentId, runId: handle.id, requestId: handle.requestId, model: executor,
  } }]);
  assert.equal(await session.close({ reason: 'idle' }), undefined);
}

for (const fast of [undefined, 'false', 'true'] as const) {
  test(`installed Cursor preserves Fast ${fast ?? 'omission'} through native resolution`, async (t) => {
    const app = await selectionPlatform(t, { model: 'tern-2', ...(fast ? { 'model-param.fast': fast } : {}) });
    const expected = { id: 'tern-2', ...(fast ? { params: [{ id: 'fast', value: fast }] } : {}) };
    await completed(app, await app.create(), expected);
    assert.deepEqual(app.evidence.requested, expected);
  });
}

test('installed Cursor resolves the auto alias to the catalog ID on the original run', async (t) => {
  const app = await selectionPlatform(t, {});
  await completed(app, await app.create(), { id: 'tern-router' });
  assert.deepEqual(app.evidence.requested, { id: 'auto' });
});

const extended = { model: 'tern-2', 'model-param.context': 'extended' };
const requested = { id: 'tern-2', params: [{ id: 'context', value: 'extended' }] };

test('installed Cursor derives max mode when only the extended variant matches', async (t) => {
  const app = await selectionPlatform(t, extended);
  await completed(app, await app.create(), { ...requested, maxMode: true });
  assert.deepEqual(app.evidence.requested, requested);
});

test('installed Cursor retains the resolved max-only variant when the send catalog is limited', async (t) => {
  const app = await selectionPlatform(t, extended, ['send']);
  await completed(app, await app.create(), { ...requested, maxMode: true });
  assert.deepEqual(app.evidence.requested, requested);
});

// Distinguish each peer's actual fallback from a provider that dropped the request.
const release = installedCursorRelease();
async function refusedCreation(app: Platform) {
  await assert.rejects(async () => app.create(), (cause: unknown) => {
    assert.ok(cause instanceof Error && 'error' in cause);
    assert.partialDeepStrictEqual(cause.error, { code: 'cursor_sdk_rate_limited', category: 'rate_limited' });
    return true;
  });
  assert.deepEqual(app.lookups, ['create']);
  const { providerCatalog, ...operations } = app.calls;
  assert.ok(providerCatalog > 0);
  assert.deepEqual(operations, { create: 1, send: 0, acquire: 0, execute: 0, stream: 0, wait: 0 });
}

for (const limited of [['create'], ['create', 'send']] as const) {
  test(`installed Cursor resolves or refuses auto with a catalog limit at ${limited.join(' and ')}`, async (t) => {
    const app = await selectionPlatform(t, {}, limited);
    if (release === '1.4.2') await refusedCreation(app);
    else await completed(app, await app.create(), { id: limited.length === 2 ? 'auto' : 'tern-router' });
    assert.deepEqual(app.evidence.requested, { id: 'auto' });
  });
}

test('a limited catalog can prevent an explicit Fast send or leave the choice unchecked', async (t) => {
  const app = await selectionPlatform(t, { model: 'tern-2', 'model-param.fast': 'false' }, ['create', 'send']);
  const selection = { id: 'tern-2', params: [{ id: 'fast', value: 'false' }] };
  if (release === '1.4.2') await refusedCreation(app);
  else if (release === '1.5.2' || release === '1.5.3') {
    const session = await app.create();
    const outputs = await collect(session.startTurn(turn).outputs);
    assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
      ? [{ outcome: output.event.payload.outcome, code: output.event.payload.error?.code, selection: parseCursorRunSelection(output.evidence) }]
      : []), [{ outcome: 'failed', code: 'cursor_sdk_configuration_invalid', selection: { kind: 'unavailable', reason: 'no_run' } }]);
    const { providerCatalog, ...operations } = app.calls;
    assert.ok(providerCatalog > 0);
    assert.deepEqual(operations, { create: 1, send: 1, acquire: 0, execute: 0, stream: 0, wait: 0 });
    assert.deepEqual(app.lookups, ['create', 'send']);
    assert.equal(await session.close({ reason: 'idle' }), undefined);
  } else await completed(app, await app.create(), selection);
  assert.deepEqual(app.evidence.requested, selection);
});
