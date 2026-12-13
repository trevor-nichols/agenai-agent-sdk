// ------------------------------------------------------------------------------------------------
//                callLedger.test.ts - A sent call settles only by Codex's answer or the observed exit, and reports once if its caller left - Dependencies: client, transport, authLogin
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

import { createCodexCallWaiters } from '../src/node/client/joinedCall.js';
import { CodexAppServerClient } from '../src/node/client.js';
import type { CodexProviderDiagnostic } from '../src/node/options.js';
import { createCodexAppServerProcessTransport } from '../src/node/processTransport.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { createScriptedCodexAppServerTransport, type CodexAppServerTransport, type ScriptedCodexAppServerTransport } from '../src/node/transport.js';
import { createCodexLoginTestInstance, createScriptedCodexLogin } from './support/authLogin.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

/** A scripted Codex whose output stream the test can lose and whose exit it observes when it says so. */
function ledgerClient() {
  const base = createScriptedCodexAppServerTransport();
  const exit = Promise.withResolvers<void>();
  const lost = Promise.withResolvers<never>();
  lost.promise.catch(() => undefined);
  let failure: Error | null = null;
  const reports: Array<readonly [string, string]> = [];
  const transport: CodexAppServerTransport = {
    ...base,
    failure: () => failure,
    exited: () => exit.promise,
    callSettledAfterWait: (method, outcome) => { reports.push([method, outcome]); },
    receive: (signal) => Promise.race([base.receive(signal), lost.promise]),
  };
  const client = new CodexAppServerClient({ transport, idPrefix: 'ledger' });
  return {
    client,
    base,
    reports,
    loseStream: () => {
      failure = new Error('Codex app-server stdout failed.');
      lost.reject(failure);
    },
    exit: () => exit.resolve(),
  };
}

async function until(done: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 500 && !done(); turn += 1) await tick();
  assert.ok(done(), `waited for ${what}`);
}

const sentMethod = (base: ScriptedCodexAppServerTransport, method: string) =>
  until(() => base.sentMessages.some((message) => 'method' in message && message.method === method), `${method} to be sent`);

async function state(promise: Promise<unknown>): Promise<'pending' | 'resolved' | 'rejected'> {
  let seen: 'pending' | 'resolved' | 'rejected' = 'pending';
  promise.then(() => { seen = 'resolved'; }, () => { seen = 'rejected'; });
  for (let turn = 0; turn < 5; turn += 1) await tick();
  return seen;
}

// ------------------------------------------------------------------------------------------------
//                The ledger
// ------------------------------------------------------------------------------------------------

test("a caller's abort ends its wait for a sent call at once, and Codex's late answer is reported once with the call's method and outcome", async () => {
  const { client, base, reports, exit } = ledgerClient();
  try {
    const answered = new AbortController();
    const config = client.readConfig({ signal: answered.signal });
    await sentMethod(base, 'config/read');
    answered.abort();
    await assert.rejects(config, /config\/read aborted/u);

    const refused = new AbortController();
    const models = client.listModels({ signal: refused.signal });
    await sentMethod(base, 'model/list');
    refused.abort();
    await assert.rejects(models, /model\/list aborted/u);
    assert.deepEqual(reports, []);

    base.push({ id: 'ledger-1', result: { config: {} } });
    base.push({ id: 'ledger-2', error: { code: -32603, message: 'fixture refusal' } });
    await until(() => reports.length === 2, 'both late outcomes');
    base.push({ id: 'ledger-1', result: { config: {} } });
    const after = client.readConfig();
    await sentMethod(base, 'config/read');
    base.push({ id: 'ledger-3', result: { config: {} } });
    await after;
    assert.deepEqual(reports, [
      ['config/read', 'codex_call_answered_after_wait'],
      ['model/list', 'codex_call_refused_after_wait'],
    ]);
  } finally {
    exit();
    await client.close();
  }
});

test("a lost stream leaves a sent call open until the process's exit is observed, and its caller's abort still ends its wait meanwhile", async () => {
  const { client, base, reports, loseStream, exit } = ledgerClient();
  try {
    const waited = client.readConfig();
    const leaving = new AbortController();
    const left = client.listModels({ signal: leaving.signal });
    await sentMethod(base, 'model/list');
    loseStream();
    assert.deepEqual(await Promise.all([state(waited), state(left)]), ['pending', 'pending']);

    leaving.abort();
    await assert.rejects(left, /model\/list aborted/u);
    assert.equal(await state(waited), 'pending');
    assert.deepEqual(reports, []);

    exit();
    await assert.rejects(waited, /stdout failed/u);
    await until(() => reports.length > 0, 'the abandoned call to settle at the exit');
    assert.deepEqual(reports, [['model/list', 'codex_call_unanswered_at_exit']]);
  } finally {
    exit();
    await client.close();
  }
});

test("a write to Codex's process that fails after the frame was delivered ends its input, never its output: Codex's answer still settles the call, and its exit the rest", { timeout: 5_000 }, async () => {
  const delivered = Promise.withResolvers<void>();
  const codex = createScriptedCodexProcess([], () => {
    delivered.resolve();
    return Promise.reject(Object.assign(new Error('connection reset after the write entered'), { code: 'ECONNRESET' }));
  });
  codex.ignoreShutdown();
  const failures: string[] = [];
  const reports: string[] = [];
  const transport = createCodexAppServerProcessTransport({
    authMode: 'chatgpt', binaryPath: '/usr/bin/true', workingDirectory: process.cwd(), env: {}, spawner: () => codex.process,
    onFailure: (failure) => { failures.push(failure.reasonCode); },
  });
  const client = new CodexAppServerClient({ transport: { ...transport, callSettledAfterWait(_method, outcome) { reports.push(outcome); } }, idPrefix: 'reset' });
  try {
    const answered = client.readConfig();
    await delivered.promise;
    await tick();
    const unsent = client.listModels();
    assert.deepEqual(await Promise.all([state(answered), state(unsent)]), ['pending', 'pending']);
    codex.push({ id: 'reset-1', result: { config: {}, origins: {} } });
    assert.deepEqual(await answered, { config: {}, origins: {} });
    assert.equal(await state(unsent), 'pending');
    codex.exit(0);
    await assert.rejects(unsent, { reasonCode: 'codex_app_server_stdin_failed' });
    assert.deepEqual({ failures, reports, sent: codex.sentMessages.map((message) => 'method' in message ? message.method : '') },
      { failures: ['codex_app_server_stdin_failed'], reports: [], sent: ['config/read'] });
  } finally {
    codex.exit(0);
    await client.close();
  }
});

test("replies Codex's process writes as the client's close ends its input, and it exits, settle every abandoned call as answered", { timeout: 5_000 }, async () => {
  const codex = createScriptedCodexProcess();
  codex.ignoreShutdown();
  const reports: string[] = [];
  const transport = createCodexAppServerProcessTransport({
    authMode: 'chatgpt', binaryPath: '/usr/bin/true', workingDirectory: process.cwd(), env: {}, spawner: () => codex.process,
  });
  const client = new CodexAppServerClient({ transport: { ...transport, callSettledAfterWait(_method, outcome) { reports.push(outcome); } }, idPrefix: 'exit-burst' });
  try {
    const calls = Array.from({ length: 64 }, () => {
      const leaving = new AbortController();
      return { leaving, left: assert.rejects(client.readConfig({ signal: leaving.signal }), /config\/read aborted/u) };
    });
    for (const { leaving } of calls) leaving.abort();
    await Promise.all(calls.map(({ left }) => left));
    assert.equal(codex.sentMessages.length, 64);
    codex.process.stdin.once('finish', () => {
      codex.writeStdout(`${codex.sentMessages.map((request) => JSON.stringify({ id: 'id' in request ? request.id : null, result: { config: {} } })).join('\n')}\n`);
      codex.exit(0);
    });
    await client.close();
    assert.deepEqual(reports, Array.from({ length: 64 }, () => 'codex_call_answered_after_wait'));
  } finally {
    codex.exit(0);
    await client.close();
  }
});

test("a sign-out caller waiting through the RPC deadline and process exit receives the unconfirmed result without an after-wait diagnostic", { timeout: 5_000 }, async (t) => {
  const logout = createScriptedCodexLogin({ hold: ['account/logout'] });
  const diagnostics: CodexProviderDiagnostic[] = [];
  const { authentication } = await createCodexLoginTestInstance(t, {
    logins: [logout], options: { limits: { requestTimeoutMs: 200 }, onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
  });
  assert.deepEqual(await authentication.signOut!({}), { status: 'accepted' });
  assert.equal(logout.codex.killed(), true);
  await new Promise<void>(setImmediate);
  assert.deepEqual(diagnostics.filter((diagnostic) => diagnostic.reasonCode.startsWith('codex_call_')), []);
});

for (const closeFails of [false, true]) {
  test(`notifications delivered after the last receipt survive a ${closeFails ? 'timed-out' : 'successful'} close`, async () => {
    const transport = createScriptedCodexAppServerTransport();
    const notice = { method: 'account/login/completed', params: { loginId: 'test-value-0000', success: false } };
    const client = new CodexAppServerClient({ idPrefix: 'closing', transport: { ...transport, async close() {
      transport.push(notice);
      if (closeFails) throw new Error('close deadline');
      await transport.close();
    } } });
    const receipt = client.logoutAccount();
    transport.push({ id: 'closing-1', result: {} });
    await receipt;
    if (closeFails) await assert.rejects(client.close(), /close deadline/u);
    else await client.close();
    assert.deepEqual(client.takePendingMessage(), notice);
    assert.equal(client.takePendingMessage(), undefined);
    await transport.close();
  });
}

test('a joined request retains its native receipt past the RPC signal while an application caller waits', async () => {
  const { client, base, reports } = ledgerClient();
  const waiters = createCodexCallWaiters('turn');
  const deadline = new AbortController();
  const receipt = client.logoutAccount({ waiters, signal: deadline.signal });
  const caller = waiters.wait(receipt, undefined, null);
  try {
    await sentMethod(base, 'account/logout');
    deadline.abort();
    base.push({ id: 'ledger-1', result: {} });
    assert.deepEqual(await caller, {});
    assert.deepEqual(reports, []);
  } finally { await client.close(); }
});
