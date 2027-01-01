// ------------------------------------------------------------------------------------------------
//                ports.test.ts - Controlled openings, output ownership and cleanup against the runtime fake
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAgentCapabilities, parseAgentConfigurationRevisionId, parseAgentProviderKey, parseAgentSessionId, parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import {
  agentCleanupOwed, AgentCleanupOwedError, createAgentEventOutput, createAgentProviderRegistry,
  createAgentProviderSessionCleanupError, isAgentProviderSessionCleanupErrorFor, type AgentProviderCreateSessionInput, type AgentProviderSession,
  type AgentProviderStartTurnInput, type MaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';
import { createFakeAgentProvider } from '@agen-ai/agent-runtime/testing';

import { restrictControlPorts, type ControlPortHooks } from '../../src/controls/ports.js';
import { buildControlConfiguration, projectControlConfiguration } from '../../src/controls/projection.js';
import { ControlError } from '../../src/controls/types.js';
import { catalog, entry, selectField, singleSelect } from '../fixtures/dependentOptions.js';

const open = {
  sessionId: parseAgentSessionId('controls:session'), workingDirectory: '/workspace', onBindingCreated() {},
  configuration: {
    kind: 'selected', revision: parseAgentConfigurationRevisionId('controls:1'), catalogRevision: 1,
    selections: [{ key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'fake-model' } }],
  },
} satisfies AgentProviderCreateSessionInput;
const turn: AgentProviderStartTurnInput = {
  turnId: parseAgentTurnId('controls:turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'One task' }],
};

async function fixture() {
  const fake = createFakeAgentProvider();
  const raw = await fake.driver.materialize(fake.definition);
  const catalog = await raw.configuration!.listConfiguration();
  const events: string[] = [];
  let claimed = false;
  let started = false;
  const hooks: ControlPortHooks = {
    catalog: () => catalog,
    claim(input) {
      if (claimed) throw new ControlError('reused', 'open');
      claimed = true;
      events.push('claim');
      return input.configuration;
    },
    opened() { events.push('opened'); },
    begin() {
      if (started) throw new ControlError('reused', 'send');
      started = true;
      events.push('begin');
    },
    failed(phase) { events.push('failed:' + phase); },
    terminal(outcome) { events.push(outcome); },
    cleanup(status) { events.push(status); },
    retire() { events.push('retire'); },
    release() { events.push('release'); },
  };
  return { fake, raw, hooks, events, catalog };
}

function withSession(raw: MaterializedAgentProviderInstance, wrap: (session: AgentProviderSession) => AgentProviderSession) {
  return { ...raw, adapter: { ...raw.adapter, async createSession(input: AgentProviderCreateSessionInput) {
    return wrap(await raw.adapter.createSession(input));
  } } };
}

test('the registry preserves one reader and a private request, with only the approved configuration and operations', async (t) => {
  const { fake, raw, hooks, events, catalog } = await fixture();
  const driver = { ...fake.driver, materialize: () => restrictControlPorts({
    ...raw, configuration: { listConfiguration() { throw new Error('unexpected unscoped read'); } },
    adapter: { ...raw.adapter, sessionInteractions: { kind: 'supported', producerOwnership: 'exclusive', humanWait: ['bounded'],
      mappings: [{ openingOperation: 'create', requestKind: 'decision' }, { openingOperation: 'resume', requestKind: 'decision' }] } },
  }, hooks) };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  t.after(async () => { await registry.dispose(); });
  const instance = registry.requireInstance(fake.definition.instanceId);
  const { adapter, capabilities } = instance;
  assert.equal(adapter.resumption.kind, 'unsupported');
  assert.equal(adapter.branching.kind, 'unsupported');
  assert.equal(adapter.authentication.kind, raw.adapter.authentication.kind);
  assert.equal(adapter.executionInput?.kind, 'unsupported');
  assert.equal(adapter.approvalPolicy?.kind, 'unsupported');
  assert.equal(adapter.hostBinding?.kind, 'unsupported');
  assert.equal(capabilities.turns.structuredOutput.kind, 'unsupported');
  assert.equal(capabilities.input.images.kind, 'unsupported');
  assert.equal(capabilities.input.contentReferences.kind, 'unsupported');
  assert.equal(capabilities.turns.steer.kind, 'unsupported');
  assert.equal(capabilities.operations.kind, 'unsupported');
  assert.equal(capabilities.collaboration.kind, 'supported');
  assert.deepEqual(capabilities.collaboration.controlActions, ['stop', 'inspect']);
  assert.equal(adapter.sessionInteractions?.kind, 'supported');
  assert.deepEqual(adapter.sessionInteractions.mappings, [{ openingOperation: 'create', requestKind: 'decision' }]);
  assert.deepEqual(await instance.configuration!.listConfiguration(), catalog);
  const session = await adapter.createSession(open);
  assert.equal(session.configuration.kind, 'selectable');
  assert.equal((await session.configuration.listConfiguration()).fields[0]?.mutable, false);
  assert.equal(catalog.fields[0]?.mutable, true);
  assert.equal(session.operations.kind, 'unsupported');
  assert.equal(session.steering.kind, 'unsupported');
  const execution = session.startTurn(turn);
  assert.notEqual(execution.input?.kind, 'supported');
  const outcomes = [];
  for await (const output of execution.outputs) {
    if (output.kind !== 'event') continue;
    if (output.event.type === 'request.opened') {
      const request = output.event.payload.request;
      assert.equal(request.requestKind, 'approval');
      const selected = request.options[0]!;
      assert.deepEqual(await execution.resolveRequest({ resolution: {
        requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: selected.optionId,
      } }), { status: 'delivered' });
    }
    if (output.event.type === 'turn.completed') outcomes.push(output.event.payload.outcome);
  }
  assert.deepEqual(outcomes, ['completed']);
  assert.equal(fake.snapshot().resolutions.length, 1);
  assert.deepEqual(fake.snapshot().turnIds, [turn.turnId]);
  await session.close({});
  await registry.dispose();
  assert.deepEqual(events, ['claim', 'opened', 'begin', 'completed', 'retire', 'confirmed', 'release']);
});

test('session configuration lists the approved model’s dependent menu without changing the instance catalog', async (t) => {
  const { fake, raw, hooks } = await fixture();
  const menu = catalog(
    selectField('effort', 'low', ['low']),
    { ...selectField('model', 'a', ['a', 'b']), revision: 9, options: [
      { optionId: 'a', label: 'A', dependentOptions: [entry('effort', ['low'])] },
      { optionId: 'b', label: 'B', dependentOptions: [entry('effort', ['high'])] },
    ] },
  );
  const projection = projectControlConfiguration(menu, buildControlConfiguration(menu, { model: 'b', effort: 'high' }));
  const driver = { ...fake.driver, materialize: () => restrictControlPorts(raw, { ...hooks, catalog: () => projection.catalog }) };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  t.after(async () => { await registry.dispose(); });
  const instance = registry.requireInstance(fake.definition.instanceId);
  const session = await instance.adapter.createSession({ ...open, configuration: projection.sessionConfiguration });
  t.after(async () => { await session.close({}); });
  assert.equal(session.configuration.kind, 'selectable');
  const listed = await session.configuration.listConfiguration();
  assert.equal(singleSelect(listed, 'model').currentValue, 'b');
  assert.equal(singleSelect(listed, 'effort').currentValue, 'high');
  assert.deepEqual(singleSelect(listed, 'effort').options, entry('effort', ['high']).options);
  assert.ok(listed.fields.every((field) => !field.mutable));
  assert.deepEqual(await instance.configuration!.listConfiguration(), menu);
});

test('claim and begin happen synchronously, while losing callers leave the first launch and interruption intact', async () => {
  const { fake, raw, hooks, events } = await fixture();
  const instance = restrictControlPorts(raw, hooks);
  const first = instance.adapter.createSession(open);
  assert.deepEqual(events, ['claim']);
  await assert.rejects(async () => instance.adapter.createSession(open), /reused/u);
  const session = await first;
  const execution = session.startTurn(turn);
  assert.deepEqual(events, ['claim', 'opened', 'begin']);
  assert.throws(() => session.startTurn(turn), /reused/u);
  const reader = execution.outputs[Symbol.asyncIterator]();
  assert.throws(() => execution.outputs[Symbol.asyncIterator](), /reused/u);
  await reader.next();
  assert.equal(session.interruption.kind, 'supported');
  await session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
  await reader.next();
  assert.equal((await reader.next()).done, true);
  assert.deepEqual(events, ['claim', 'opened', 'begin', 'canceled']);
  assert.deepEqual(fake.snapshot().createdSessionIds, [open.sessionId]);
  await instance.dispose();
});

test('the raw adapter receives the same text snapshot across consent callbacks and deferred reads', async (t) => {
  const { raw, hooks } = await fixture();
  const controller = new AbortController();
  const onProviderExecutionStarted = () => {};
  const text = { type: 'text' as const, text: 'Approved text' };
  const input = { ...turn, parts: [text], summary: 'Original', signal: controller.signal, onProviderExecutionStarted };
  let captured: AgentProviderStartTurnInput | undefined;
  const instance = restrictControlPorts(withSession(raw, owner => ({
    ...owner,
    startTurn(request) {
      captured = request;
      return owner.startTurn(request);
    },
  })), { ...hooks, begin(request) {
    hooks.begin(request);
    text.text = 'Changed during consent';
    input.summary = 'Changed';
  } });
  t.after(() => instance.dispose());
  const session = await instance.adapter.createSession(open);
  session.startTurn(input);
  input.parts.push({ ...text });
  input.turnId = parseAgentTurnId('replacement');
  controller.abort();
  assert.ok(captured);
  assert.deepEqual(captured.parts, [{ type: 'text', text: 'Approved text' }]);
  assert.equal(captured.summary, 'Original');
  assert.equal(captured.turnId, turn.turnId);
  assert.equal(captured.onProviderExecutionStarted, onProviderExecutionStarted);
  assert.equal(captured.signal, controller.signal);
  assert.equal(captured.signal.aborted, true);
});

test('a consent callback cannot replace the opening scope, signal or interaction policy', async t => {
  const { raw, hooks } = await fixture();
  const controller = new AbortController();
  const onRequest = () => {};
  const input = { ...open, signal: controller.signal, interactions: { onRequest, limits: { maxRetainedRequests: 1 } } };
  let captured: AgentProviderCreateSessionInput | undefined;
  const instance = restrictControlPorts({
    ...raw,
    adapter: { ...raw.adapter, async createSession(request) {
      captured = request;
      return raw.adapter.createSession(request);
    } },
  }, { ...hooks, claim(scope) {
    const configuration = hooks.claim(scope);
    input.sessionId = parseAgentSessionId('changed');
    input.workingDirectory = '/changed';
    input.signal = AbortSignal.abort();
    input.onBindingCreated = () => assert.fail('Changed binding handler');
    input.interactions.onRequest = () => assert.fail('Changed interaction handler');
    input.interactions.limits.maxRetainedRequests = 99;
    return configuration;
  } });
  t.after(() => instance.dispose());
  const session = await instance.adapter.createSession(input);
  assert.ok(captured);
  assert.equal(captured.sessionId, open.sessionId);
  assert.equal(captured.workingDirectory, open.workingDirectory);
  assert.equal(captured.signal, controller.signal);
  assert.equal(captured.onBindingCreated, open.onBindingCreated);
  assert.equal(captured.interactions?.onRequest, onRequest);
  assert.equal(captured.interactions?.limits?.maxRetainedRequests, 1);
  await session.close({});
});

test('a competing approval or output never enters the original provider', async () => {
  const output = { kind: 'json_schema', schema: { type: 'object', properties: {}, required: [], additionalProperties: false } } as const;
  for (const input of [{ ...open, approvalPolicy: { kind: 'host' } as const }, { ...open, output }]) {
    const { fake, raw, hooks, events } = await fixture();
    const instance = restrictControlPorts(raw, hooks);
    await assert.rejects(async () => instance.adapter.createSession(input), /unsupported/u);
    assert.deepEqual(fake.snapshot().createdSessionIds, []);
    assert.deepEqual(events, ['claim', 'failed:open']);
    await instance.dispose();
  }
  const { raw, hooks, events } = await fixture();
  const instance = restrictControlPorts(withSession(raw, (owner) => ({
    ...owner, startTurn() { assert.fail('must not enter the provider'); },
  })), hooks);
  const session = await instance.adapter.createSession(open);
  assert.throws(() => session.startTurn({ ...turn, output }), /unsupported/u);
  assert.deepEqual(events, ['claim', 'opened', 'begin', 'failed:send']);
  await instance.dispose();
});

test('the direct port refuses malformed text and non-text parts before provider entry', async () => {
  const image = { type: 'image', source: {
    type: 'local_file', path: '/workspace/test.png', sha256: 'a'.repeat(64), mediaType: 'image/png', byteSize: 1, widthPixels: 1, heightPixels: 1,
  } } as const;
  for (const [part, code] of [[{ type: 'text', text: '' }, 'invalid'], [image, 'unsupported']] as const) {
    const { raw, hooks, events } = await fixture();
    const instance = restrictControlPorts(withSession(raw, owner => ({
      ...owner, startTurn() { assert.fail('must not enter the provider'); },
    })), hooks);
    const session = await instance.adapter.createSession(open);
    assert.throws(() => session.startTurn({ ...turn, parts: [part] }),
      (error: unknown) => error instanceof ControlError && error.reason.code === code && error.reason.phase === 'send');
    assert.deepEqual(events, ['claim', 'opened', 'begin', 'failed:send']);
    await instance.dispose();
  }
});

test('only the delegated input and provider can transfer failed opening cleanup to the caller', async () => {
  for (const fault of ['none', 'identity', 'provider']) {
    const { raw, hooks, events } = await fixture();
    let attempts = 0;
    const instance = restrictControlPorts({ ...raw, adapter: { ...raw.adapter, createSession(input) {
      assert.notEqual(input, open);
      throw createAgentProviderSessionCleanupError({
        providerKey: fault === 'provider' ? parseAgentProviderKey('other') : raw.capabilities.providerKey,
        openingInput: fault === 'identity' ? { ...input } : input, errors: [new Error('open failed')],
        retryCleanup() { attempts++; },
      });
    } } }, hooks);
    const failure: unknown = await Promise.resolve(instance.adapter.createSession(open)).catch((error: unknown) => error);
    if (fault === 'none') {
      assert.ok(isAgentProviderSessionCleanupErrorFor(failure, open));
      assert.deepEqual(events, ['claim', 'failed:open', 'owed']);
      await Promise.all([failure.retryCleanup(), failure.retryCleanup()]);
      assert.equal(attempts, 1);
    } else {
      assert.ok(failure instanceof Error);
      assert.equal(isAgentProviderSessionCleanupErrorFor(failure, open), false);
      assert.deepEqual(events, ['claim', 'failed:open']);
    }
    await instance.dispose();
    assert.equal(attempts, fault === 'none' ? 1 : 0);
  }
});

test('a refused opening returns a retry for a close that reports work still owed', async () => {
  const { raw, hooks } = await fixture();
  let attempts = 0;
  const instance = restrictControlPorts(withSession(raw, owner => ({
    ...owner, close(input) {
      assert.equal(input.reason, 'contract_rejected');
      return ++attempts <= 2 ? agentCleanupOwed(['native close']) : owner.close(input);
    },
  })), { ...hooks, opened() { throw new ControlError('stale', 'open'); } });
  const failure: unknown = await Promise.resolve(instance.adapter.createSession(open)).catch((error: unknown) => error);
  assert.ok(isAgentProviderSessionCleanupErrorFor(failure, open));
  assert.ok(failure.errors[1] instanceof AgentCleanupOwedError);
  await assert.rejects(failure.retryCleanup(), AgentCleanupOwedError);
  await Promise.all([failure.retryCleanup(), failure.retryCleanup()]);
  await instance.dispose();
  assert.equal(attempts, 3);
});

test('an opening refused after creation retains its close debt, even after the instance disposed', async () => {
  const { raw, hooks, events, fake } = await fixture();
  let attempts = 0;
  const instance = restrictControlPorts(withSession(raw, (owner) => ({
    ...owner, close(input) {
      if (++attempts === 1) throw new Error('unconfirmed');
      if (attempts === 2) return agentCleanupOwed(['native close']);
      return owner.close(input);
    },
  })), { ...hooks, opened() { throw new ControlError('stale', 'open'); } });
  const failure: unknown = await Promise.resolve(instance.adapter.createSession(open)).catch((error: unknown) => error);
  assert.ok(isAgentProviderSessionCleanupErrorFor(failure, open));
  assert.ok(failure.errors[0] instanceof ControlError && failure.errors[0].reason.code === 'stale');
  assert.match(String(failure.errors[1]), /unconfirmed/u);
  assert.deepEqual(events, ['claim', 'failed:open', 'owed']);
  assert.deepEqual(await instance.dispose(), agentCleanupOwed(['native close']));
  assert.ok(!events.includes('release'));
  await Promise.all([instance.dispose(), instance.dispose()]);
  await failure.retryCleanup();
  assert.equal(attempts, 3);
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
  assert.deepEqual(events.slice(-2), ['confirmed', 'release']);
  assert.equal(events.filter((entry) => entry === 'retire').length, 1);
});

test('a late opening is rejected and closed before disposal releases the instance', async () => {
  const { raw, hooks, fake, events } = await fixture();
  const pending = Promise.withResolvers<AgentProviderSession>();
  const instance = restrictControlPorts({ ...raw, adapter: { ...raw.adapter, createSession: () => pending.promise } }, hooks);
  const opening = instance.adapter.createSession(open);
  assert.deepEqual(await instance.dispose(), agentCleanupOwed(['session opening']));
  assert.ok(!events.includes('release'));
  pending.resolve(await raw.adapter.createSession(open));
  await assert.rejects(async () => opening, /canceled/u);
  assert.equal(fake.snapshot().closeCounts[open.sessionId], 1);
  await instance.dispose();
  assert.deepEqual(events.slice(-2), ['confirmed', 'release']);
});

test('managed configuration stays managed and native automatic compaction remains observable', async () => {
  const { raw, hooks } = await fixture();
  const instance = restrictControlPorts({ ...raw, capabilities: parseAgentCapabilities({
    ...raw.capabilities, configuration: { kind: 'managed' }, context: { ...raw.capabilities.context,
      compaction: { kind: 'supported', triggers: ['automatic', 'manual'], sameSessionContinuation: true } },
  }) }, hooks);
  assert.equal(instance.configuration, undefined);
  assert.deepEqual(instance.capabilities.context.compaction,
    { kind: 'supported', triggers: ['automatic'], sameSessionContinuation: true });
  const session = await instance.adapter.createSession({ ...open,
    configuration: { kind: 'managed', revision: parseAgentConfigurationRevisionId('managed:1') } });
  assert.equal(session.configuration.kind, 'managed');
  await instance.dispose();
});

test('a failed close cannot start another disposal while the first disposal callback is pending', async () => {
  const { raw, hooks, events } = await fixture();
  const wait = Promise.withResolvers<void>();
  const failed = new Error('close failed');
  let closes = 0;
  let disposals = 0;
  const instance = restrictControlPorts({
    ...withSession(raw, (owner) => ({
      ...owner,
      close(input) {
        if (++closes === 1) throw failed;
        return owner.close(input);
      },
    })),
    async dispose() {
      if (++disposals === 1) await wait.promise;
      await raw.dispose();
    },
  }, hooks);
  await instance.adapter.createSession(open);
  const first = instance.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  const join = instance.dispose();
  assert.equal(disposals, 1);
  wait.resolve();
  for (const result of [first, join]) await assert.rejects(async () => result, failed);
  assert.equal(events.includes('release'), false);
  await instance.dispose();
  assert.equal(closes, 2);
  assert.equal(disposals, 1);
  assert.deepEqual(events.slice(-2), ['confirmed', 'release']);
});

test('disposal retries only the remaining debt after a thrown instance callback', async () => {
  const { raw, hooks, events } = await fixture();
  let closes = 0;
  let disposals = 0;
  const instance = restrictControlPorts({
    ...withSession(raw, (owner) => ({ ...owner, close(input) { closes++; return owner.close(input); } })),
    async dispose() {
      if (++disposals === 1) throw new Error('provider stop failed');
      if (disposals === 2) return agentCleanupOwed(['stop']);
      await raw.dispose();
    },
  }, hooks);
  await instance.adapter.createSession(open);
  await assert.rejects(async () => instance.dispose(), /provider stop failed/u);
  assert.deepEqual(await instance.dispose(), agentCleanupOwed(['stop']));
  assert.equal(events.includes('release'), false);
  await instance.dispose();
  await instance.dispose();
  assert.equal(disposals, 3);
  assert.equal(closes, 1);
  assert.equal(events.filter((entry) => entry === 'release').length, 1);
});

test('a foreign terminal and a failed read cannot certify the original turn', async () => {
  for (const failure of ['foreign', 'error', 'missing']) {
    const { raw, hooks, events } = await fixture();
    const failed = new Error('read failed');
    const instance = restrictControlPorts(withSession(raw, (owner) => ({
      ...owner, startTurn(input) {
        const execution = owner.startTurn(input);
        async function* outputs() {
          if (failure === 'error') throw failed;
          if (failure === 'missing') return;
          yield createAgentEventOutput({
            protocolVersion: 14, sessionId: open.sessionId, turnId: parseAgentTurnId('other'), type: 'turn.completed',
            occurredAt: '2026-01-01T00:00:00.000Z',
            payload: { outcome: 'completed', structuredOutput: { kind: 'not_requested' } },
          });
        }
        return { ...execution, outputs: outputs() };
      },
    })), hooks);
    const session = await instance.adapter.createSession(open);
    const reader = session.startTurn(turn).outputs[Symbol.asyncIterator]();
    if (failure === 'error') await assert.rejects(reader.next(), failed);
    else {
      if (failure === 'foreign') assert.equal((await reader.next()).done, false);
      assert.equal((await reader.next()).done, true);
    }
    assert.deepEqual(events, ['claim', 'opened', 'begin', 'failed:observe']);
    await instance.dispose();
  }
});

test('close revokes a pending send before native cleanup and keeps the rejection across retries', async () => {
  const { raw, hooks, events } = await fixture();
  let attempts = 0;
  const instance = restrictControlPorts(withSession(raw, (owner) => ({
    ...owner, close(input) {
      assert.equal(events.filter((entry) => entry === 'closing').length, 1);
      if (++attempts === 1) return agentCleanupOwed(['session close']);
      return owner.close(input);
    },
  })), { ...hooks, closing() { events.push('closing'); } });
  const session = await instance.adapter.createSession(open);
  const close = session.close({});
  assert.throws(() => session.startTurn(turn), /canceled/u);
  assert.deepEqual(await close, agentCleanupOwed(['session close']));
  await session.close({});
  assert.throws(() => session.startTurn(turn), /canceled/u);
  await instance.dispose();
  assert.deepEqual(events, ['claim', 'opened', 'closing', 'owed', 'retire', 'confirmed', 'release']);
});

test('post-open revocation still closes the native session if its failure observer throws', async () => {
  const { raw, hooks, fake } = await fixture();
  const instance = restrictControlPorts(raw, {
    ...hooks,
    opened() { throw new ControlError('stale', 'open'); },
    failed() { throw new Error('observer failed'); },
  });
  await assert.rejects(async () => instance.adapter.createSession(open), /observer failed/u);
  assert.equal(fake.snapshot().closeCounts[open.sessionId], 1);
  await instance.dispose();
});
