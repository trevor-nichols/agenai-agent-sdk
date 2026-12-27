// ------------------------------------------------------------------------------------------------
//                startDeadlineHandshake.test.ts - The start deadline covers the full handshake - Dependencies: processTransport, seamsInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexProviderDiagnostic } from '../src/node/options.js';
import { CodexAppServerProcessTransportError, createCodexAppServerProcessTransport } from '../src/node/processTransport.js';
import { codexHandshakeEnd } from '../src/node/processTransport/startDeadline.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { CODEX_TEST_BINARY, codexSessionInput } from './support/codexHarness.js';
import { createSeamsInstance } from './support/seamsInstance.js';

/** Codex answers `initialize` this long after spawn, and a late read this long after its send, within one start time. */
type Timing = Readonly<{ startMs: number; initializeAtMs: number; lateReadMs: number }>;
const TIMING: Timing = { startMs: 240, initializeAtMs: 212, lateReadMs: 40 };
/** Codex's real work takes a moment, so it always outlasts what the handshake left of the start time. */
const WORK_MS = 30;
const UNREAD = 'codex_app_server_configuration_unread';
const START_TIMEOUT = 'codex_app_server_start_timeout';

type OpeningRead = 'unanswered' | 'late';

const methods = (codex: ScriptedCodexProcess) => codex.sentMessages.flatMap((message) => 'method' in message && 'id' in message ? [message.method] : []);

// ------------------------------------------------------------------------------------------------
//                Verified API-key login
// ------------------------------------------------------------------------------------------------

const LOGIN = { id: 2, method: 'account/login/start', params: { type: 'apiKey', apiKey: 'test-only-canary' } };
const COMPLETION = { method: 'account/login/completed', params: { loginId: null, success: true, error: null } };

function keyHandshake(t: test.TestContext, verified = true) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const codex = createScriptedCodexProcess();
  const transport = createCodexAppServerProcessTransport({
    binaryPath: CODEX_TEST_BINARY, workingDirectory: '/workspace', spawner: () => codex.process,
    authMode: 'api_key', env: {}, apiKey: () => LOGIN.params.apiKey,
    ...(verified ? { verifyAuthority: () => {} } : {}),
    startDeadline: { timeoutMs: TIMING.startMs, endsWith: codexHandshakeEnd('api_key') },
  });
  t.after(() => transport.close());
  return { codex, transport };
}

for (const method of ['initialize', 'config/read', 'modelProvider/list']) {
  test(`a login completion during verified ${method} fails before any key write`, async (t) => {
    const { codex, transport } = keyHandshake(t);
    await transport.send({ id: 1, method });
    codex.push(COMPLETION);
    await assert.rejects(transport.send(LOGIN), { reasonCode: 'codex_api_key_login_completion_invalid' });
    assert.deepEqual(methods(codex), [method]);
  });
}

test('a verified login cannot write after the deadline while its timer callback is still queued', async (t) => {
  const { codex, transport } = keyHandshake(t);
  t.mock.timers.setTime(TIMING.startMs);
  await assert.rejects(transport.send(LOGIN), { reasonCode: START_TIMEOUT });
  assert.deepEqual(methods(codex), []);
});

test('neither a different login nor the key completion ends the deadline for post-login checks', async (t) => {
  const { codex, transport } = keyHandshake(t);
  t.mock.timers.tick(TIMING.startMs - 1);
  await transport.send(LOGIN);
  codex.push({ method: COMPLETION.method, params: { ...COMPLETION.params, loginId: 'other' } });
  codex.push(COMPLETION);
  await transport.send({ id: 3, method: 'account/read' });
  t.mock.timers.tick(1);
  const failure = transport.failure?.();
  assert.ok(failure instanceof CodexAppServerProcessTransportError);
  assert.equal(failure.reasonCode, START_TIMEOUT);
  assert.deepEqual(methods(codex), ['account/login/start', 'account/read']);
});

for (const verified of [false, true]) {
  test(`an API-key process stays alive after ${verified ? 'the client confirms verification' : 'ordinary login completes'}`, async (t) => {
    const { codex, transport } = keyHandshake(t, verified);
    await transport.send(LOGIN);
    codex.push(COMPLETION);
    if (verified) transport.finishVerifiedLogin?.();
    t.mock.timers.tick(TIMING.startMs);
    await transport.send({ id: 3, method: 'model/list' });
    assert.deepEqual(methods(codex), ['account/login/start', 'model/list']);
  });
}

// ------------------------------------------------------------------------------------------------
//                Ordinary startup
// ------------------------------------------------------------------------------------------------

/** Codex answers `initialize` late and `config/read` never, or late after its send; everything else 30 ms on. */
function slowOpening(read: OpeningRead, timing: Timing): ScriptedCodexProcess {
  const spawnedAt = Date.now();
  const respond = createCodexScriptResponder({});
  const later = (codex: ScriptedCodexProcess, ms: number, replies: readonly CodexAppServerInboundMessage[]) => {
    setTimeout(() => { for (const reply of replies) codex.push(reply); }, Math.max(0, ms));
  };
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message && 'id' in message)) return;
    if (message.method === 'initialize') later(codex, timing.initializeAtMs - (Date.now() - spawnedAt), respond(message));
    else if (message.method === 'config/read') { if (read === 'late') later(codex, timing.lateReadMs, respond(message)); }
    else later(codex, WORK_MS, respond(message));
  });
}

async function slowInstance(t: test.TestContext, purpose: 'session' | 'probe', read: OpeningRead, timing = TIMING) {
  const diagnostics: CodexProviderDiagnostic[] = [];
  const processes: ScriptedCodexProcess[] = [];
  const fixture = await createSeamsInstance({
    options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); }, limits: { processStartTimeoutMs: timing.startMs } },
    codex: (spawned) => {
      if (spawned !== purpose) return undefined;
      processes.push(slowOpening(read, timing));
      return processes.at(-1);
    },
  });
  t.after(() => fixture.dispose());
  const codes = () => diagnostics.map(({ reasonCode }) => reasonCode);
  return { fixture, processes, codes };
}

// ------------------------------------------------------------------------------------------------
//                Work After A Slow Opening
// ------------------------------------------------------------------------------------------------

// A late read is answered within the request timeout of its send, however much start time the handshake used, so it is read.
for (const read of ['unanswered', 'late'] as const) {
  const unread = read === 'unanswered';

  test(`a session whose opening read is ${read} past its start time opens its thread and stays up`, async (t) => {
    const { fixture, processes, codes } = await slowInstance(t, 'session', read);

    const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
    t.after(() => session.close({ reason: 'other' }));

    assert.deepEqual(methods(processes[0]!), ['initialize', 'config/read', 'configRequirements/read', 'thread/start']);
    assert.equal(processes[0]!.killed(), false);
    assert.deepEqual([codes().includes(UNREAD), codes().includes(START_TIMEOUT)], [unread, false]);
  });

  test(`readiness whose opening read is ${read} past its start time asks Codex for the account and its models`, async (t) => {
    const { fixture, processes, codes } = await slowInstance(t, 'probe', read);

    const readiness = await fixture.instance.checkReadiness();

    assert.deepEqual([readiness.status, readiness.reason?.code], ['ready', undefined]);
    assert.deepEqual(methods(processes[0]!).slice(0, 5), ['initialize', 'config/read', 'configRequirements/read', 'account/read', 'model/list']);
    assert.deepEqual([codes().includes(UNREAD), codes().includes(START_TIMEOUT)], [unread, false]);
  });

  test(`a catalog whose opening read is ${read} past its start time lists Codex's models${unread ? '' : ' and its configuration'}`, async (t) => {
    const { fixture, processes, codes } = await slowInstance(t, 'probe', read);

    // Without the configuration its opening could not read, the catalog itself fails; its process never does.
    const listed = await Promise.resolve(fixture.instance.configuration!.listConfiguration()).then(() => true, () => false);

    assert.ok(processes.length > 0);
    assert.ok(processes.every((codex) => methods(codex).includes('model/list')), JSON.stringify(processes.map(methods)));
    assert.deepEqual([listed, codes().includes(UNREAD), codes().includes(START_TIMEOUT)], [!unread, unread, false], JSON.stringify(codes()));
  });
}

test('a catalog whose handshake used 300 ms of a 400 ms start time lists its configuration when its read answers 150 ms after its send', async (t) => {
  const { fixture, codes } = await slowInstance(t, 'probe', 'late', { startMs: 400, initializeAtMs: 300, lateReadMs: 150 });

  const catalog = await Promise.resolve(fixture.instance.configuration!.listConfiguration());

  assert.ok(JSON.stringify(catalog).includes('model'), JSON.stringify(catalog));
  assert.deepEqual([codes().includes(UNREAD), codes().includes(START_TIMEOUT)], [false, false], JSON.stringify(codes()));
});
