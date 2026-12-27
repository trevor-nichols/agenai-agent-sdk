// ------------------------------------------------------------------------------------------------
//                verificationFixtures.test.ts - Default Codex lifecycle and adverse native observations - Dependencies: seams, verificationPeer
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { createCodexAppServerProcessTransport } from '../src/node/processTransport.js';
import { codexRecord, type CodexJsonObject } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { CODEX_TEST_BINARY, codexSessionInput } from './support/codexHarness.js';
import { readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { createSeamsInstance } from './support/seamsInstance.js';
import { codexCatalogConfiguration } from './support/testConfiguration.js';
import { createVerificationPeer, verificationAccount, verificationModels } from './support/verificationPeer.js';

const KEY = 'sk-synthetic-verification-key-only';
const opening = { model: 'gpt-6-luna', modelProvider: 'openai', reasoningEffort: null };
const task = {
  turnId: parseAgentTurnId('verification-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
} as const;

for (const key of [false, true]) {
  test(`default ${key ? 'explicit key' : 'CLI login'} route preserves probe and session traffic, terminal and cleanup`, async () => {
    const peer = createVerificationPeer({ opening });
    const fixture = await createSeamsInstance({
      codex: peer.codex, configuration: { env: {}, ...(key ? { credentials: { apiKey: KEY } } : {}) },
    });
    try {
      const { instance } = fixture;
      assert.equal((await instance.checkReadiness()).status, 'ready');
      const catalog = await instance.configuration!.listConfiguration();
      const options = (key: string) => catalog.fields.flatMap((field) =>
        field.key === key && field.fieldKind === 'single_select' ? field.options.map(({ optionId }) => optionId) : []);
      assert.deepEqual(options('model'), ['codex-default', ...CODEX_EFFECTIVE_CONFIGURATION.modelList.data.map(({ model }) => model).sort()]);
      assert.deepEqual(options('reasoning_effort'), ['codex-default', 'high', 'low', 'max', 'medium', 'ultra', 'xhigh']);
      const configuration = codexCatalogConfiguration(catalog, 'selection', { model: 'gpt-5.6-luna', reasoning_effort: 'low' });
      const session = await instance.adapter.createSession(codexSessionInput(fixture, { configuration }));
      const execution = session.startTurn(task);
      const outputs = await settleWithin(Array.fromAsync(readProviderOutputs(execution.outputs)), 'the turn to finish');
      assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
        ? [[output.event.payload.outcome, output.evidence?.category, output.evidence?.source]] : []),
        [['completed', 'provider_event', 'turn/completed']]);
      assert.equal(JSON.stringify(outputs).includes(KEY), false);
      await session.close({ reason: 'other' });

      const startup = ['initialize', 'initialized', ...(key ? ['account/login/start'] : []), 'config/read', 'configRequirements/read'];
      assert.deepEqual(fixture.spawns.map(({ purpose, codex }) => [
        purpose, ...codex.sentMessages.map((frame) => 'method' in frame ? frame.method : 'response'),
      ]), [
        ['probe', ...startup, 'account/read', 'model/list', 'permissionProfile/list'],
        ['session', ...startup, 'thread/start', 'turn/start', 'thread/settings/update'],
      ]);
      for (const { env } of fixture.spawns) assert.equal(env.OPENAI_API_KEY, key ? KEY : undefined);
      assert.deepEqual(peer.writes('account/login/start').map(({ params }) => params?.apiKey === KEY), key ? [true, true] : []);
      assert.equal(peer.receipts('account/login/start').length, key ? 2 : 0);
      assert.deepEqual(peer.writes('turn/start').map(({ params }) => [params?.model, params?.effort]), [['gpt-5.6-luna', 'low']]);
      assert.equal(peer.receipts('turn/start').length, 1);
      assert.equal(peer.writes('thread/settings/update')[0]!.params?.model, opening.model);
      peer.assertClosed();
    } finally {
      await fixture.dispose();
    }
  });
}

test('a fresh readiness probe can conceal a same-plan user switch and the first model page can hide another', async () => {
  let clock = Date.parse('2026-12-27T00:00:00Z');
  const [first] = CODEX_EFFECTIVE_CONFIGURATION.modelList.data;
  const peer = createVerificationPeer({
    reads: {
      'account/read': ({ index }) => ({ result: verificationAccount(`user-${index}`, 'workspace-one') }),
      'model/list': verificationModels,
    },
  });
  const fixture = await createSeamsInstance({ codex: peer.codex, options: { now: () => new Date(clock), env: {} } });
  try {
    const readiness = async () => {
      const checked = await fixture.instance.checkReadiness();
      assert.equal(checked.status, 'ready');
      return codexRecord(checked.diagnostics.data).authentication;
    };
    const original = await readiness();
    assert.deepEqual(original, { route: 'harness_login', accountType: 'chatgpt', planType: 'plus' });
    clock += 30_001;
    assert.deepEqual(await readiness(), original);
    assert.deepEqual(peer.receipts('account/read').map((frame) => 'result' in frame && codexRecord(frame.result).userId),
      ['user-0', 'user-1']);
    assert.deepEqual(peer.writes('model/list').map(({ params }) => params?.cursor), [undefined, undefined]);
    const catalog = await fixture.instance.configuration!.listConfiguration();
    const models = catalog.fields.find((field) => field.key === 'model');
    assert.ok(models?.fieldKind === 'single_select');
    assert.deepEqual(models.options.map((choice) => choice.optionId), ['codex-default', first!.model]);
  } finally {
    await fixture.dispose();
    peer.assertClosed();
  }
});

test('native settings can disagree with the wire pair on either side of a start receipt', async () => {
  const receipt = Promise.withResolvers<void>();
  const peer = createVerificationPeer({
    opening,
    turn: ({ count, threadId }) => {
      const update = { method: 'thread/settings/updated', params: {
        threadId, threadSettings: { modelProvider: 'openai', model: 'gpt-6-sol', effort: 'high' },
      } };
      return count === 1 ? { beforeReceipt: [update], receiptAfter: receipt.promise } : { afterReceipt: [update] };
    },
  });
  const fixture = await createSeamsInstance({ codex: peer.codex, options: { env: {} } });
  try {
    const catalog = await fixture.instance.configuration!.listConfiguration();
    const configuration = codexCatalogConfiguration(catalog, 'selection', { model: 'gpt-5.6-luna', reasoning_effort: 'low' });
    const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture, { configuration }));
    const run = (id: string) => Array.fromAsync(readProviderOutputs(session.startTurn({ ...task, turnId: parseAgentTurnId(id) }).outputs));
    const first = run('first');
    await waitUntil(() => peer.writes('turn/start').length > 0, 'the first task write');
    assert.equal(peer.receipts('turn/start').length, 0);
    const { received } = peer.processes.find((child) => child.purpose === 'session')!;
    const early = received.at(-1);
    assert.ok(early && 'method' in early && early.method === 'thread/settings/updated');
    receipt.resolve();
    for (const result of [await settleWithin(first, 'the first turn'), await settleWithin(run('second'), 'the second turn')]) {
      assert.deepEqual(result.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
        ? [output.event.payload.outcome] : []), ['completed']);
    }
    const updates = received.flatMap((frame) => 'method' in frame && frame.method === 'thread/settings/updated'
      ? [codexRecord(frame.params?.threadSettings)] : []);
    const receipts = peer.receipts('turn/start');
    assert.deepEqual(received.flatMap((frame) => 'method' in frame ? [frame.method] : receipts.includes(frame) ? ['receipt'] : []),
      ['thread/settings/updated', 'receipt', 'turn/started', 'turn/completed', 'receipt', 'turn/started', 'thread/settings/updated', 'turn/completed']);
    assert.deepEqual(updates.map(({ model, effort }) => [model, effort]), [['gpt-6-sol', 'high'], ['gpt-6-sol', 'high']]);
    assert.deepEqual(peer.writes('turn/start').map(({ params }) => [params?.model, params?.effort]),
      [['gpt-5.6-luna', 'low'], ['gpt-5.6-luna', 'low']]);
    await session.close({ reason: 'other' });
  } finally {
    receipt.resolve();
    await fixture.dispose();
    peer.assertClosed();
  }
});

// Exercise methods that the default driver does not yet issue through the actual JSONL transport.
test('controlled route, cursor, child and held active replies leave history, branching and shutdown independent', async () => {
  const active = Promise.withResolvers<void>();
  const end = Promise.withResolvers<void>();
  const endpoint = (count: number) => count === 1 ? 'https://api.openai.com/v1' : 'https://unapproved.invalid/v1';
  const peer = createVerificationPeer({
    reads: {
      'model/list': verificationModels,
      'config/read': ({ count }) => ({ result: { config: { model_provider: 'openai', openai_base_url: endpoint(count) } } }),
      'modelProvider/list': ({ count }) => ({ result: { defaultProviderId: 'openai', canChangeDefault: false,
        data: [{ id: 'openai', name: 'OpenAI', canEdit: false, baseUrl: endpoint(count), settings: { type: 'openai' } }] } }),
      'account/read': ({ count }) => ({ result: verificationAccount('user-one', count === 1 ? 'workspace-one' : 'workspace-two') }),
      'thread/read': ({ params }) => ({ after: active.promise, result: {
        thread: { id: params.threadId!, modelProvider: 'openai', model: null, reasoningEffort: null, turns: [] }, readState: null,
      } }),
    },
    turn: ({ count }) => count === 1 ? {
      terminalAfter: end.promise, status: 'failed',
      afterReceipt: [{ method: 'thread/settings/updated', params: { threadId: 'child', threadSettings: { model: 'child-only' } } }],
    } : { status: 'interrupted' },
  });
  const transport = createCodexAppServerProcessTransport({
    binaryPath: CODEX_TEST_BINARY, workingDirectory: '/workspace', authMode: 'chatgpt', env: {}, spawner: peer.spawn,
  });
  let id = 0;
  const receive = () => settleWithin(transport.receive(), 'the next native frame');
  const request = async (method: string, params: CodexJsonObject = {}) => {
    await transport.send({ id: ++id, method, params });
    const frame = await receive();
    assert.ok('result' in frame && frame.id === id);
    return codexRecord(frame.result);
  };
  try {
    for (const count of [1, 2]) {
      const config = codexRecord((await request('config/read')).config);
      const providers = (await request('modelProvider/list')).data;
      assert.ok(Array.isArray(providers));
      assert.equal(config.openai_base_url, endpoint(count));
      assert.equal(providers[0].baseUrl, endpoint(count));
      const route = codexRecord((await request('account/read')).workspaceRouting);
      assert.equal(route.chatgptAccountId, count === 1 ? 'workspace-one' : 'workspace-two');
    }
    const page = await request('model/list');
    assert.equal(page.nextCursor, 'next');
    const last = await request('model/list', { cursor: page.nextCursor });
    assert.equal(last.nextCursor, null);
    assert.ok(Array.isArray(page.data) && Array.isArray(last.data));
    assert.deepEqual([...page.data, ...last.data], CODEX_EFFECTIVE_CONFIGURATION.modelList.data);
    const threadId = String(codexRecord((await request('thread/start')).thread).id);
    const first = codexRecord((await request('turn/start', { threadId })).turn);
    await receive(); // turn/started
    const child = await receive();
    assert.ok('method' in child && child.params?.threadId === 'child');
    await transport.send({ id: ++id, method: 'thread/read', params: { threadId, includeTurns: false } });
    const activeId = id;
    assert.equal(peer.receipts('thread/read').length, 0);
    const history = async (threadId: string) => codexRecord((await request('thread/read', { threadId, includeTurns: true })).thread);
    assert.deepEqual((await history(threadId)).turns, [{ id: first.id, status: 'inProgress' }]);
    active.resolve();
    const observation = await receive();
    assert.ok('result' in observation && observation.id === activeId);
    const thread = codexRecord(codexRecord(observation.result).thread);
    assert.deepEqual([thread.id, thread.model, thread.reasoningEffort], [threadId, null, null]);
    end.resolve();
    const terminal = async () => {
      const frame = await receive();
      assert.ok('method' in frame && frame.method === 'turn/completed');
      return codexRecord(frame.params?.turn).status;
    };
    assert.equal(await terminal(), 'failed');
    const fork = codexRecord((await request('thread/fork', { threadId, lastTurnId: first.id! })).thread);
    assert.deepEqual((await history(String(fork.id))).turns, [{ id: first.id, status: 'failed' }]);
    await request('turn/start', { threadId: fork.id! });
    await receive();
    assert.equal(await terminal(), 'interrupted');

    const childProcess = peer.processes[0]!;
    const allowExit = childProcess.scripted.ignoreShutdown();
    try {
      const closing = transport.close();
      await waitUntil(() => childProcess.scripted.process.stdin.writableFinished, 'Codex stdin to close');
      assert.equal(childProcess.closed(), false);
      childProcess.scripted.exit(0);
      await closing;
    } finally {
      allowExit();
      childProcess.scripted.exit(0);
    }
  } finally {
    active.resolve();
    end.resolve();
    await transport.close();
    peer.assertClosed();
  }
});
