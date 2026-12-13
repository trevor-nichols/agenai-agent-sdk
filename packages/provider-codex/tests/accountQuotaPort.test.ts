// ------------------------------------------------------------------------------------------------
//                accountQuotaPort.test.ts - No-turn native reads and account-fenced observations - Dependencies: codexHarness, accountQuotaNativeServer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId, type AgentAccountQuotaSnapshot } from '@agen-ai/agent-protocol';

import type { CodexJsonValue } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { CODEX_ACCOUNT_QUOTA_FIXTURE as fixture, createCodexAccountQuotaNativeServer as nativeServer } from './support/accountQuotaNativeServer.js';
import { codexSessionInput, createCodexTestInstance, type CodexTestInstanceInput } from './support/codexHarness.js';
import { createCodexEnvironmentServer, turnCompleted, type CodexEnvironmentServer } from './support/environmentFixture.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';

const signal = new AbortController().signal;

async function quotaInstance(t: TestContext, input: CodexTestInstanceInput = {}) {
  const harness = await createCodexTestInstance(input);
  t.after(() => harness.dispose());
  const port = harness.instance.accountQuota;
  if (port.kind !== 'query_and_observe') throw new Error('Expected a supported Codex quota port.');
  return { harness, port, quotaSpawns: () => harness.spawned.filter((spawn) => spawn.purpose === 'account_quota') };
}

function available(snapshot: AgentAccountQuotaSnapshot) {
  assert.equal(snapshot.state, 'available');
  if (snapshot.state !== 'available') throw new Error('Expected available quota.');
  return snapshot;
}

function methods(process: ScriptedCodexProcess): string[] {
  return process.sentMessages.flatMap((message) => 'method' in message ? [message.method] : []);
}

async function settled(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the condition.');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  for (let tick = 0; tick < 8; tick += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Quota reads from `quota` in order; sessions and sign-outs each get a Codex that answers turns and `account/logout`. */
function byPurpose(quota: ScriptedCodexProcess[], sessions: CodexEnvironmentServer[]): CodexTestInstanceInput['processes'] {
  return (spawn) => {
    if (spawn.purpose === 'account_quota') return quota.shift() ?? assert.fail('No scripted quota process.');
    const server = createCodexEnvironmentServer(spawn.cwd);
    if (spawn.purpose === 'session') sessions.push(server);
    return server.process;
  };
}

test('Codex quota control sends only initialize/account reads, omits rate-limit params and closes the process', async (t) => {
  const server = nativeServer();
  const { harness, port } = await quotaInstance(t, { processes: [server.process] });
  const snapshot = available(await port.query({ signal }));
  assert.ok(snapshot.windows.length > 0);
  assert.deepEqual(methods(server.process), ['initialize', 'initialized', 'config/read', 'configRequirements/read', 'account/read', 'account/rateLimits/read']);
  const read = server.process.sentMessages.find((message) => 'method' in message && message.method === 'account/rateLimits/read');
  assert.ok(read);
  assert.equal(Object.hasOwn(read, 'params'), false);
  assert.equal(server.process.killed(), true);
  // Codex's configuration is read before the first quota process, so the credentials it names are known.
  assert.deepEqual(harness.spawned.map(({ purpose, cwd }) => [purpose, cwd]), [['probe', harness.workingDirectory], ['account_quota', harness.workingDirectory]]);
  assert.equal(JSON.stringify(snapshot).includes('synthetic-model-pool'), false);
});

test('Codex quota classifies API and missing protected credentials without starting native work', async (t) => {
  const apiKey = await quotaInstance(t, { configuration: { credentials: { apiKey: 'sk-test' } }, processes: [] });
  assert.equal((await apiKey.port.query({ signal })).state, 'inapplicable');
  assert.deepEqual(apiKey.harness.spawned, []);

  const signedOut = await quotaInstance(t, { probe: { account: 'none' }, processes: [] });
  assert.equal((await signedOut.harness.instance.checkReadiness()).status, 'missing_credentials');
  assert.equal((await signedOut.port.query({ signal })).state, 'authentication_required');
  assert.deepEqual(signedOut.quotaSpawns(), []);
});

test('Codex quota distinguishes unauthenticated account reads without reading limits', async (t) => {
  const server = nativeServer({ account: null });
  const { port } = await quotaInstance(t, { processes: [server.process] });
  assert.equal((await port.query({ signal })).state, 'authentication_required');
  assert.equal(methods(server.process).includes('account/rateLimits/read'), false);
  assert.equal(server.process.killed(), true);
});

test('Codex quota reads the account as readiness does: no sign-in needed is inapplicable, an account it cannot verify is unavailable', async (t) => {
  const cases: readonly (readonly [string, CodexJsonValue, AgentAccountQuotaSnapshot['state']])[] = [
    ['Codex needs no OpenAI sign-in', { account: null, requiresOpenaiAuth: false }, 'inapplicable'],
    ['no account and no requiresOpenaiAuth', { account: null }, 'temporarily_unavailable'],
    ['an empty result', {}, 'temporarily_unavailable'],
    ['an account type this provider does not know', { account: { type: 'enterpriseSso' }, requiresOpenaiAuth: true }, 'temporarily_unavailable'],
  ];
  for (const [name, accountRead, state] of cases) {
    await t.test(name, async (sub) => {
      const server = nativeServer({ accountRead });
      const { port } = await quotaInstance(sub, { processes: [server.process] });
      assert.equal((await port.query({ signal })).state, state);
      assert.deepEqual(methods(server.process), ['initialize', 'initialized', 'config/read', 'configRequirements/read', 'account/read']);
      assert.equal(server.process.killed(), true);
    });
  }
});

test('Codex quota reads limits from a native version newer than any recorded one', async (t) => {
  const server = nativeServer({ version: '9.4.0' });
  const { port } = await quotaInstance(t, { processes: [server.process] });
  assert.equal((await port.query({ signal })).state, 'available');
  assert.equal(methods(server.process).includes('account/rateLimits/read'), true);
});

test('a native push wins over a pending full read without poisoning subsequent sparse state', async (t) => {
  const response = Promise.withResolvers<CodexJsonValue>();
  const first = nativeServer();
  const second = nativeServer({ read: () => response.promise });
  const { port } = await quotaInstance(t, { processes: [first.process, second.process] });
  await port.query({ signal });
  const query = port.query({ signal });
  await second.quotaRequested;
  second.process.push({ method: 'account/rateLimits/updated', params: fixture.examples.sparse });
  response.resolve(fixture.examples.full);
  const snapshot = available(await query);
  assert.ok(snapshot.windows.some((window) => window.measurement.kind === 'percentage' && window.measurement.usedPercent === 43));
  assert.ok(snapshot.windows.some((window) => window.period.kind === 'unknown' && window.period.durationSeconds === 604_800));
});

test('credential replacement discards old observations and cannot return old in-flight account data', async (t) => {
  const probe = { planType: 'plus' };
  const response = Promise.withResolvers<CodexJsonValue>();
  const first = nativeServer({ read: () => response.promise });
  const sessions: CodexEnvironmentServer[] = [];
  const quota = [first.process, nativeServer().process, nativeServer({ account: null }).process];
  const { harness, port } = await quotaInstance(t, { probe, processes: byPurpose(quota, sessions) });
  const session = await harness.adapter.createSession(codexSessionInput(harness));

  const query = port.query({ signal });
  await first.quotaRequested;
  probe.planType = 'pro';
  const authenticationState = harness.instance.authenticationState;
  if (!authenticationState) throw new Error('Codex instances report their authentication state.');
  assert.equal((await authenticationState.read()).status, 'authenticated');
  response.resolve(fixture.examples.full);
  const switched = await query;
  assert.equal(switched.state, 'temporarily_unavailable');
  assert.equal('windows' in switched, false);

  const next = available(await port.query({ signal }));
  sessions[0]!.process.push({ method: 'account/rateLimits/updated', params: fixture.examples.sparse });
  assert.ok(turnCompleted(await Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId('codex-quota-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  }).outputs))));
  const observed = port.observe({ signal })[Symbol.asyncIterator]();
  assert.deepEqual((await observed.next()).value, next);
  await observed.return?.();

  const authentication = harness.adapter.authentication;
  if (authentication.kind !== 'supported' || !authentication.signOut) throw new Error('Codex harness-login instances sign out natively.');
  assert.deepEqual(await authentication.signOut({}), { status: 'completed' });
  const afterSignOut = port.observe({ signal })[Symbol.asyncIterator]();
  assert.equal('windows' in (await afterSignOut.next()).value, false);
  await afterSignOut.return?.();
  assert.equal((await port.query({ signal })).state, 'authentication_required');
});

test("a session in a Codex home of its own leaves the instance home's quota as it was; a session home that is the instance home updates it", async (t) => {
  for (const runsIn of ['its own home', 'the instance home'] as const) {
    await t.test(runsIn, async (sub) => {
      const sessions: CodexEnvironmentServer[] = [];
      const path = runsIn === 'its own home' ? '/srv/codex-homes/quota-session' : '/srv/codex-homes/quota-instance';
      const { harness, port } = await quotaInstance(sub, {
        configuration: { homePath: '/srv/codex-homes/quota-instance' },
        options: { sessionHome: async () => ({ path, release: async () => undefined }) },
        processes: byPurpose([nativeServer().process], sessions),
      });
      const session = await harness.adapter.createSession(codexSessionInput(harness));
      const before = available(await port.query({ signal }));
      sessions[0]!.process.push({ method: 'account/rateLimits/updated', params: fixture.examples.sparse });
      assert.ok(turnCompleted(await Array.fromAsync(readProviderOutputs(session.startTurn({
        turnId: parseAgentTurnId('codex-quota-session-home-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
      }).outputs))));

      const observed = port.observe({ signal })[Symbol.asyncIterator]();
      const after = available((await observed.next()).value);
      await observed.return?.();
      if (runsIn === 'its own home') assert.deepEqual(after, before);
      else assert.ok(after.windows.some((window) => window.measurement.kind === 'percentage' && window.measurement.usedPercent === 43));
    });
  }
});

test('malformed quota notifications stay outside ordinary native message execution', async (t) => {
  const sessions: CodexEnvironmentServer[] = [];
  const { harness, port } = await quotaInstance(t, { processes: byPurpose([], sessions) });
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  sessions[0]!.process.push({ method: 'account/rateLimits/updated', params: { unexpected: 'private-native-sentinel' } });
  const outputs = await Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId('codex-quota-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  }).outputs));
  assert.ok(turnCompleted(outputs));
  assert.equal(JSON.stringify(outputs).includes('private-native-sentinel'), false);
  const observed = port.observe({ signal })[Symbol.asyncIterator]();
  const snapshot = (await observed.next()).value;
  assert.equal(snapshot.state, 'temporarily_unavailable');
  assert.equal(JSON.stringify(snapshot).includes('private-native-sentinel'), false);
  await observed.return?.();
});

test('aborting native quota reads closes the control transport and releases the single read slot', async (t) => {
  const silent = createScriptedCodexProcess();
  const { port } = await quotaInstance(t, { processes: [silent, nativeServer().process] });
  const controller = new AbortController();
  const rejected = assert.rejects(Promise.resolve(port.query({ signal: controller.signal })), /aborted/u);
  await settled(() => methods(silent).includes('initialize'));
  controller.abort();
  await rejected;
  await settled(() => silent.killed());
  assert.equal((await port.query({ signal })).state, 'available');
});

test('cancellation settles a pending transport factory and closes its late result without initializing it', async (t) => {
  const server = nativeServer();
  const { port, quotaSpawns } = await quotaInstance(t, { processes: [server.process] });
  const controller = new AbortController();
  const rejected = assert.rejects(Promise.resolve(port.query({ signal: controller.signal })), { name: 'AbortError' });
  controller.abort();
  await rejected;
  assert.equal((await port.query({ signal })).state, 'available');
  assert.equal(quotaSpawns().length, 1);
  assert.deepEqual(methods(server.process), ['initialize', 'initialized', 'config/read', 'configRequirements/read', 'account/read', 'account/rateLimits/read']);
});

test('cancellation closes quota control even while native stdin is backpressured', async (t) => {
  const stalled = createScriptedCodexProcess();
  const writing = Promise.withResolvers<void>();
  Object.assign(stalled.process, { stdin: new Writable({ write() { writing.resolve(); } }) });
  const { port } = await quotaInstance(t, { processes: [stalled], options: { limits: { terminationGracePeriodMs: 20 } } });
  const controller = new AbortController();
  const rejected = assert.rejects(Promise.resolve(port.query({ signal: controller.signal })), /aborted/u);
  await writing.promise;
  controller.abort();
  await rejected;
  await settled(() => stalled.killed());
});
