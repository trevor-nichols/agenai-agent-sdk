// ------------------------------------------------------------------------------------------------
//                ownership.test.ts - Teardown ordering and process rejection behavior
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { createCursorProviderDriver } from '../src/node/index.js';
import { AgentProviderSessionCleanupError, isAgentProviderSessionCleanupErrorFor } from '@agen-ai/agent-runtime';
import type { RunResult } from '@cursor/sdk';
import type { CursorAgent, CursorRun } from '../src/node/index.js';
import { createScriptedCursorSdk, loadCursorFixture } from '../src/testing/index.js';
import { collect, events, definition, open, sessionInput, turn } from './support.js';
import { childFixtureEnvironment } from './support/isolatedHome.mjs';
import { fixtureEnvironmentPreload } from './support/fixtureEnvironment.mjs';

const fixture = await loadCursorFixture();

function heldRun(steer?: CursorRun['steer']) {
  const result = Promise.withResolvers<RunResult>();
  const streaming = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const log: string[] = [];
  const run: CursorRun = {
    async *stream() { streaming.resolve(); await result.promise; },
    wait: () => result.promise,
    async cancel() { log.push('cancel'); canceled.resolve(); },
    ...(steer ? { steer } : {}),
  };
  const agent: CursorAgent = {
    agentId: 'agent-held', model: undefined,
    async send() { return run; },
    close() { log.push('close'); result.resolve({ id: 'run-held', status: 'cancelled' }); },
    async [Symbol.asyncDispose]() { this.close(); },
  };
  const sdk = createScriptedCursorSdk(fixture);
  return { sdk: { ...sdk, Agent: { ...sdk.Agent, async create() { return agent; } } },
    log, streaming, canceled, result };
}

test('interrupt dispatch is shared and its acknowledgement waits for native result and stream', async () => {
  const harness = heldRun();
  const { registry, instance } = await open({ sdk: async () => harness.sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const publications = collect(session.startTurn(turn).outputs);
    await harness.streaming.promise;
    if (session.interruption.kind !== 'supported') throw new Error('Missing interrupt.');
    const interrupt = { turnId: turn.turnId, reason: 'user_requested' } as const;
    const first = session.interruption.interruptTurn(interrupt);
    const second = session.interruption.interruptTurn(interrupt);
    await harness.canceled.promise;
    assert.deepEqual(harness.log, ['cancel']);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(await Promise.race([first, Promise.resolve('pending native completion')]), 'pending native completion');
    harness.result.resolve({ id: 'run-held', status: 'cancelled' });
    assert.deepEqual(await Promise.all([first, second]), [{ status: 'canceled' }, { status: 'canceled' }]);
    assert.deepEqual(events(await publications).at(-1)?.payload, { outcome: 'canceled', structuredOutput: { kind: 'not_requested' } });
  } finally { await registry.dispose(); }
});

test('interrupt racing a native error returns the definitive failed receipt', async () => {
  const harness = heldRun();
  const { registry, instance } = await open({ sdk: async () => harness.sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = collect(session.startTurn(turn).outputs);
    await harness.streaming.promise;
    if (session.interruption.kind !== 'supported') throw new Error('Missing interrupt.');
    const receipt = session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
    await harness.canceled.promise;
    harness.result.resolve({ id: 'run-held', status: 'error', error: { message: 'native failure won the race' } });
    const settled = await receipt;
    assert.equal(settled.status, 'failed');
    assert.equal('error' in settled && settled.error?.message, 'native failure won the race');
    const published = events(await output).at(-1);
    assert.equal(published?.type, 'turn.completed');
    if (published?.type === 'turn.completed') assert.equal(published.payload.outcome, 'failed');
  } finally { await registry.dispose(); }
});

test('close settles pending native pull and steer without requiring iterator return', { timeout: 5_000 }, async () => {
  const steer = Promise.withResolvers<'revert_to_followup'>();
  const received = Promise.withResolvers<string>();
  const harness = heldRun(async (text) => { received.resolve(text); return steer.promise; });
  const create = harness.sdk.Agent.create;
  const sdk = { ...harness.sdk, Agent: { ...harness.sdk.Agent, async create() {
    const agent = await create();
    return { ...agent, async [Symbol.asyncDispose]() { await agent[Symbol.asyncDispose](); steer.resolve('revert_to_followup'); } };
  } } };
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const reader = session.startTurn(turn).outputs[Symbol.asyncIterator]();
    assert.equal((await reader.next()).value?.event.type, 'turn.started');
    const pendingPull = reader.next().catch((error: Error) => error.name);
    await harness.streaming.promise;
    if (session.steering.kind !== 'supported') throw new Error('Missing steer.');
    const pendingSteer = Promise.resolve(session.steering.steerTurn({
      turnId: turn.turnId, parts: [{ type: 'text', text: '  New text\n' }],
    })).catch((error: Error) => error.name);
    assert.equal(await received.promise, '  New text\n');
    assert.equal(await session.close({ reason: 'other' }), undefined); // The validated runtime types close void.
    const steering = await pendingSteer;
    assert.equal(typeof steering === 'string' ? steering : steering.status, 'rejected');
    await pendingPull;
    await reader.return?.();
    assert.deepEqual(harness.log, ['cancel', 'close']);
  } finally { await registry.dispose(); }
});

for (const [native, expected] of [
  ['revert_to_followup', 'rejected'], [{ outcome: 'queued' }, 'delivery_uncertain'],
] as const) {
  test(`steering distinguishes ${JSON.stringify(native)} from queue admission`, async () => {
    const harness = heldRun(async () => native);
    const { registry, instance } = await open({ sdk: async () => harness.sdk });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const change = collect(session.startTurn(turn).outputs);
      await harness.streaming.promise;
      if (session.steering.kind !== 'supported') throw new Error('Missing steer.');
      assert.equal((await session.steering.steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text: 'followup' }] })).status, expected);
      harness.result.resolve({ id: 'run-held', status: 'finished' });
      await change;
    } finally { await registry.dispose(); }
  });
}

const rejectionProbe = `
  import { createCursorProviderDriver } from '@agen-ai/provider-cursor/node';
  import { CURSOR_PROVIDER_KEY } from '@agen-ai/provider-cursor';
  const mode = process.argv[1];
  const listeners = process.listenerCount('unhandledRejection');
  if (mode === 'listener') process.on('unhandledRejection', (error) => console.log(error.message));
  if (mode === 'once-before') process.once('unhandledRejection', (error) => console.log(error.message));
  const diagnostics = [];
  const driver = createCursorProviderDriver({ onDiagnostic: (event) => {
      diagnostics.push(event.reasonCode);
      if (mode === 'async-observer') return Promise.reject(new Error('application diagnostic rejected'));
    },
    sdk: async () => {
      if (mode === 'cursor' || mode === 'async-observer') {
        const error = new Error('scripted transport closure');
        error.name = 'WriteIterableClosedError';
        void Promise.reject(error);
      }
      return { Agent: { create() {} }, Cursor: { models: { list() {} } }, version: '1.4.2' };
    }
  });
  const definition = { providerKey: CURSOR_PROVIDER_KEY, instanceId: 'cursor-probe', driverConfiguration: {} };
  const a = await driver.materialize(definition);
  const b = await driver.materialize(definition);
  if (mode === 'once-after') process.once('unhandledRejection', (error) => console.log(error.message));
  if (mode !== 'cursor' && mode !== 'async-observer') void Promise.reject(new Error('application rejection'));
  await new Promise((resolve) => setImmediate(resolve));
  const installed = process.listenerCount('unhandledRejection') - listeners;
  assert.deepEqual(await a.dispose(), { cleanup: 'completed' });
  assert.deepEqual(await b.dispose(), { cleanup: 'completed' });
  console.log(JSON.stringify({ installed, after: process.listenerCount('unhandledRejection') - listeners, diagnostics }));
`;

test('Cursor-owned rejections are contained once per trigger while unrelated Node behavior survives', () => {
  const run = (mode: string, flag = '--unhandled-rejections=throw') => spawnSync(process.execPath, [
    flag, '--import', fixtureEnvironmentPreload, '--input-type=module', '--eval', rejectionProbe, mode,
  ], { cwd: new URL('../', import.meta.url), encoding: 'utf8', env: childFixtureEnvironment(), timeout: 5_000 });
  const cursor = run('cursor');
  assert.equal(cursor.status, 0, cursor.stderr);
  assert.deepEqual(JSON.parse(cursor.stdout), { installed: 0, after: 0, diagnostics: ['cursor_sdk_unhandled_rejection', 'cursor_sdk_unhandled_rejection'] });
  const observer = run('async-observer');
  assert.equal(observer.status, 0, observer.stderr);
  assert.deepEqual(JSON.parse(observer.stdout), { installed: 0, after: 0, diagnostics: [
    'cursor_sdk_unhandled_rejection', 'cursor_application_callback_failed',
    'cursor_sdk_unhandled_rejection', 'cursor_application_callback_failed',
  ] });
  const unrelated = run('application');
  assert.equal(unrelated.status, 1);
  assert.match(unrelated.stderr, /Error: application rejection/u);
  const listener = run('listener');
  assert.equal(listener.status, 0);
  assert.match(listener.stdout, /^application rejection\n/u);
  for (const mode of ['once-before', 'once-after']) {
    const once = run(mode);
    assert.equal(once.status, 0, once.stderr);
    assert.match(once.stdout, /^application rejection\n/u);
  }
  const warning = run('application', '--unhandled-rejections=warn');
  assert.equal(warning.status, 0);
  assert.match(warning.stderr, /UnhandledPromiseRejectionWarning/u);
});

test('failed openings retain exact close ownership until cleanup retry succeeds', async () => {
  const sdk = createScriptedCursorSdk(fixture);
  let attempts = 0;
  const driver = createCursorProviderDriver({ sdk: async () => ({
    ...sdk, Agent: { ...sdk.Agent, async create(options) {
      const agent = await sdk.Agent.create(options);
      return {
        ...agent, agentId: '\u0000',
        async [Symbol.asyncDispose]() {
          if (++attempts === 1) throw new Error('scripted disposal failure');
          await agent[Symbol.asyncDispose]();
        },
      };
    } },
  }) });
  const instance = await driver.materialize(definition);
  try {
    const opening = { ...sessionInput };
    let cleanup: AgentProviderSessionCleanupError | undefined;
    await assert.rejects(async () => instance.adapter.createSession(opening), (failure: unknown) => {
      assert(isAgentProviderSessionCleanupErrorFor(failure, opening));
      cleanup = failure;
      assert.equal(attempts, 1);
      return true;
    });
    assert(cleanup);
    await cleanup.retryCleanup();
    assert.equal(attempts, 2);
    assert.deepEqual(sdk.calls.close, [fixture.agentId]);
  } finally { assert.deepEqual(await instance.dispose(), { cleanup: 'completed' }); }
});

for (const failures of [1, 2]) test(`disposal owns a late reconfiguration handle after ${failures} close failures`, async () => {
  const sdk = createScriptedCursorSdk(fixture);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const firstAgentClosed = Promise.withResolvers<void>();
  let attempts = 0;
  const driver = createCursorProviderDriver({ settingSources: [], sdk: async () => ({
    ...sdk, Agent: { ...sdk.Agent,
      async create(options) {
        const original = await sdk.Agent.create(options);
        return { ...original, async [Symbol.asyncDispose]() {
          await original[Symbol.asyncDispose]();
          firstAgentClosed.resolve();
        } };
      },
      async resume(_agentId, options) {
        entered.resolve();
        await release.promise;
        const late = await sdk.Agent.resume!('different-native-agent', options);
        return { ...late, async [Symbol.asyncDispose]() {
          if (++attempts <= failures) throw new Error('scripted candidate close failed');
          await late[Symbol.asyncDispose]();
        } };
      },
    },
  }) });
  const instance = await driver.materialize(definition);
  const session = await instance.adapter.createSession(sessionInput);
  await collect(session.startTurn(turn).outputs);
  assert(session.configuration.kind === 'selectable');
  const changing = session.configuration.applyConfigurationSelection({
    selection: { key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
      value: { fieldKind: 'single_select', optionId: 'enabled' } },
  });
  try {
    await entered.promise;
    const disposal = Promise.resolve(instance.dispose());
    await firstAgentClosed.promise; // The active session starts closing before the candidate exists.
    release.resolve();
    if (failures === 1) assert.deepEqual(await disposal, { cleanup: 'completed' });
    else {
      assert.deepEqual(await disposal, { cleanup: 'owed' });
      assert.deepEqual(sdk.calls.close, [fixture.agentId]);
      assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
    }
    // Disposal ended the change's wait before Cursor returned the other conversation.
    assert.equal((await changing).status, 'accepted');
    assert.equal(attempts, failures + 1);
    assert.deepEqual(sdk.calls.close, [fixture.agentId, 'different-native-agent']);
  } finally {
    release.resolve();
    assert.deepEqual((await Promise.allSettled([changing, instance.dispose()]))[1], { status: 'fulfilled', value: { cleanup: 'completed' } });
  }
});
