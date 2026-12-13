// ------------------------------------------------------------------------------------------------
//                loginOwnership.test.ts - One OpenCode login at a time, owned until OpenCode settles it (D32, D47)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeDiagnosticSink } from '../src/node/index.js';
import { openCodeRecordingPath } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness } from './support/harness.js';
import { alive } from './support/processes.js';

const integrations = () => JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations;
const outcome = (output: IteratorResult<AgentProviderOutput>) =>
  output.value?.kind === 'authentication' ? [output.value.progress.status, output.value.progress.error?.code].filter(Boolean) : [];
const oauthCalls = (requests: readonly Readonly<Record<string, any>>[], method: string) =>
  requests.filter((entry) => entry.kind === 'request' && entry.method === method && entry.path.includes('/connect/oauth')).length;
/** The operations of writes OpenCode answered after every caller left, which the provider reports. */
function lateReports(): { late: unknown[]; onDiagnostic: OpenCodeDiagnosticSink } {
  const late: unknown[] = [];
  return { late, onDiagnostic(entry) { if (entry.reasonCode === 'opencode_write_settled_unawaited') late.push(entry.operation); } };
}

test('two logins started together: one reaches OpenCode, the other is refused before OpenCode is asked', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations() },
    { options: { limits: { loginPollIntervalMs: 20 } }, driverConfiguration: { credentials: 'harness-login' } });
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    const first = port.start({ attemptId: 'login:first', flow: 'browser', methodId: 'openai:chatgpt-browser' })[Symbol.asyncIterator]();
    const second = port.start({ attemptId: 'login:second', flow: 'browser', methodId: 'openai:chatgpt-token-sharing' })[Symbol.asyncIterator]();
    const results = await Promise.all([first.next(), second.next()]);
    assert.deepEqual(results.map(outcome), [['awaiting_user'], ['failed', 'opencode_login_in_progress']]);
    assert.equal(oauthCalls(harness.requests(), 'POST'), 1);
    await port.cancel({ attemptId: 'login:first' });
    await first.return?.();
  } finally {
    await harness.dispose();
  }
});

for (const [label, script] of [
  ['OpenCode still reports the attempt pending', { polls: 10_000, outcome: 'pending', cancelFailures: 1 }],
  ['OpenCode\'s status reads fail too, so nothing tells the attempt ended', { polls: 1, outcome: 'unavailable', cancelFailures: 1 }],
] as const) {
  test(`a cancel OpenCode did not confirm keeps the attempt owned while ${label}; canceled is published once OpenCode confirms one`, async () => {
    const { late, onDiagnostic } = lateReports();
    const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(),
      oauth: { 'openai:chatgpt-token-sharing': script } }, { options: { limits: { loginPollIntervalMs: 60_000 }, onDiagnostic } });
    try {
      const port = harness.instance.adapter.authentication;
      assert.ok(port.kind === 'supported');
      const login = port.start({ attemptId: 'login:attached', flow: 'browser', methodId: 'openai:chatgpt-token-sharing' })[Symbol.asyncIterator]();
      assert.deepEqual(outcome(await login.next()), ['awaiting_user']);
      const next = login.next();
      assert.deepEqual(await port.cancel({ attemptId: 'login:attached' }), { status: 'accepted' }, 'OpenCode answered 503');
      // The login joins that cancel instead of sending its own, then waits a poll interval.
      assert.equal(await Promise.race([next.then(() => 'published'), delay(300).then(() => 'still owned')]), 'still owned');
      const unconfirmed = oauthCalls(harness.requests(), 'DELETE');
      const refused = await port.start({ attemptId: 'login:other', flow: 'browser', methodId: 'openai:chatgpt-browser' })[Symbol.asyncIterator]().next();
      assert.deepEqual(outcome(refused), ['failed', 'opencode_login_in_progress']);
      assert.deepEqual(await port.cancel({ attemptId: 'login:attached' }), { status: 'canceled' }, 'OpenCode confirmed this one');
      assert.equal(oauthCalls(harness.requests(), 'DELETE'), unconfirmed + 1, 'the second cancel reached OpenCode');
      assert.deepEqual(outcome(await next), ['canceled']);
      assert.equal((await login.next()).done, true);
    } finally {
      await harness.dispose();
    }
    assert.deepEqual(late, [], 'the reader received the attempt\'s outcome, and nothing else reports it');
  });
}

test('a start whose answer was lost stays owned on an attached server until that server reports another process', async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(),
    oauth: { 'openai:chatgpt-token-sharing': { dropStart: true } } }, { options: { limits: { loginPollIntervalMs: 20 } } });
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    const start = (attemptId: string, methodId: string) => port.start({ attemptId, flow: 'browser', methodId })[Symbol.asyncIterator]();
    await assert.rejects(start('login:lost', 'openai:chatgpt-token-sharing').next(), { reasonCode: 'opencode_login_start_unconfirmed' },
      'nothing definitive is published while OpenCode may hold the attempt');
    const native = await fetch(`${harness.server().url}/api/integration/openai/connect/oauth/con_scripted0001`);
    assert.equal((await native.json()).data.status, 'pending', 'OpenCode created the attempt');
    assert.deepEqual(await port.cancel({ attemptId: 'login:lost' }), { status: 'accepted' }, 'there is no attempt id to cancel');
    assert.deepEqual(outcome(await start('login:blocked', 'openai:chatgpt-browser').next()), ['failed', 'opencode_login_in_progress']);
    await harness.server().stop();
    await harness.restartServer();
    const after = start('login:after', 'openai:chatgpt-browser');
    assert.deepEqual(outcome(await after.next()), ['awaiting_user'], 'OpenCode keeps attempts in its process: the new one holds none');
    assert.deepEqual(await port.cancel({ attemptId: 'login:lost' }), { status: 'canceled' });
    await port.cancel({ attemptId: 'login:after' });
    await after.return?.();
  } finally {
    await harness.dispose();
  }
});

test('a start OpenCode refuses with a declared error fails at once on an attached server and leaves the next login free', async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(),
    oauth: { 'openai:chatgpt-token-sharing': { refuseStart: true } } }, { options: { limits: { loginPollIntervalMs: 20 } } });
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    const start = (attemptId: string, methodId: string) => port.start({ attemptId, flow: 'browser', methodId })[Symbol.asyncIterator]();
    assert.deepEqual(outcome(await start('login:refused', 'openai:chatgpt-token-sharing').next()), ['failed', 'opencode_login_failed']);
    assert.deepEqual(await port.cancel({ attemptId: 'login:refused' }), { status: 'canceled' });
    const next = start('login:next', 'openai:chatgpt-browser');
    assert.deepEqual(outcome(await next.next()), ['awaiting_user']);
    await port.cancel({ attemptId: 'login:next' });
    await next.return?.();
  } finally {
    await harness.dispose();
  }
});

test('on a spawned server, a cancel OpenCode does not answer returns canceled only once that server has stopped', async () => {
  const { late, onDiagnostic } = lateReports();
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(),
    oauth: { 'openai:chatgpt-browser': { polls: 10_000, outcome: 'pending', cancelFailures: 1 } } },
  { options: { limits: { loginPollIntervalMs: 20 }, onDiagnostic }, driverConfiguration: { credentials: 'harness-login' } });
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    const login = port.start({ attemptId: 'login:spawned', flow: 'browser', methodId: 'openai:chatgpt-browser' })[Symbol.asyncIterator]();
    assert.deepEqual(outcome(await login.next()), ['awaiting_user']);
    const server = harness.requests().filter((entry) => entry.kind === 'launch').at(-1)!;
    assert.deepEqual(await port.cancel({ attemptId: 'login:spawned' }), { status: 'canceled' });
    assert.equal(alive(server.pid as number), false, 'the process holding the attempt had stopped');
    assert.deepEqual(outcome(await login.next()), ['canceled']);
    assert.equal((await login.next()).done, true);
  } finally {
    await harness.dispose();
  }
  assert.deepEqual(late, [], 'the reader received the attempt\'s outcome, and nothing else reports it');
});

test('a cancel OpenCode answers while it saves the account reports completed, and the login completes with that account', async () => {
  const { late, onDiagnostic } = lateReports();
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(),
    oauth: { 'openai:chatgpt-token-sharing': { polls: 10_000, outcome: 'pending', savingOnCancel: true } } },
  { options: { limits: { loginPollIntervalMs: 20 }, onDiagnostic } });
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    const login = port.start({ attemptId: 'login:saving', flow: 'browser', methodId: 'openai:chatgpt-token-sharing' })[Symbol.asyncIterator]();
    assert.deepEqual(outcome(await login.next()), ['awaiting_user']);
    assert.deepEqual(await port.cancel({ attemptId: 'login:saving' }), { status: 'completed' },
      'OpenCode\'s 204 alone confirms nothing; the account it lists after it does');
    const finished = await login.next();
    assert.deepEqual(outcome(finished), ['completed']);
    assert.equal(finished.value?.kind === 'authentication' ? finished.value.progress.accountLabel : undefined, 'OpenAI');
    assert.equal((await login.next()).done, true);
  } finally {
    await harness.dispose();
  }
  assert.deepEqual(late, [], 'the reader received the attempt\'s outcome, and nothing else reports it');
});

test('an attempt status this provider does not know keeps the login open until OpenCode reports it complete', async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(),
    oauth: { 'openai:chatgpt-token-sharing': { polls: 3, interim: 'verifying', outcome: 'complete' } } },
  { options: { limits: { loginPollIntervalMs: 20 } } });
  let login: AsyncIterator<AgentProviderOutput> | undefined;
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    login = port.start({ attemptId: 'login:interim', flow: 'browser', methodId: 'openai:chatgpt-token-sharing' })[Symbol.asyncIterator]();
    assert.deepEqual(outcome(await login.next()), ['awaiting_user']);
    assert.deepEqual(outcome(await login.next()), ['completed']);
  } finally {
    await login?.return?.();
    await harness.dispose();
  }
});

test('a cancel answered while the attempt reads a status this provider does not know stays accepted, and the login completes', async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(),
    oauth: { 'openai:chatgpt-token-sharing': { polls: 10_000, interim: 'verifying', savingOnCancel: 'slow' } } },
  { options: { limits: { loginPollIntervalMs: 20 } } });
  let login: AsyncIterator<AgentProviderOutput> | undefined;
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    login = port.start({ attemptId: 'login:interim-cancel', flow: 'browser', methodId: 'openai:chatgpt-token-sharing' })[Symbol.asyncIterator]();
    assert.deepEqual(outcome(await login.next()), ['awaiting_user']);
    assert.deepEqual(await port.cancel({ attemptId: 'login:interim-cancel' }), { status: 'accepted' });
    assert.deepEqual(outcome(await login.next()), ['completed']);
  } finally {
    await login?.return?.();
    await harness.dispose();
  }
});

test('a cancel OpenCode answers while the attempt still reads pending is not a cancel: the login completes with the account it saves', async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(),
    oauth: { 'openai:chatgpt-token-sharing': { polls: 10_000, outcome: 'pending', savingOnCancel: 'slow' } } },
  { options: { limits: { loginPollIntervalMs: 20 } } });
  let login: AsyncIterator<AgentProviderOutput> | undefined;
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    login = port.start({ attemptId: 'login:slow', flow: 'browser', methodId: 'openai:chatgpt-token-sharing' })[Symbol.asyncIterator]();
    assert.deepEqual(outcome(await login.next()), ['awaiting_user']);
    assert.deepEqual(await port.cancel({ attemptId: 'login:slow' }), { status: 'accepted' }, 'OpenCode still holds the attempt');
    assert.deepEqual(outcome(await login.next()), ['completed']);
  } finally {
    await login?.return?.();
    await harness.dispose();
  }
});

test('a cancel that finds OpenCode already completed and forgot the attempt reports the account OpenCode saved, not a cancel', async () => {
  const { late, onDiagnostic } = lateReports();
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(),
    oauth: { 'openai:chatgpt-token-sharing': { polls: 10_000, outcome: 'pending', sweptOnCancel: true } } },
  { options: { limits: { loginPollIntervalMs: 20 }, onDiagnostic } });
  let login: AsyncIterator<AgentProviderOutput> | undefined;
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    login = port.start({ attemptId: 'login:swept', flow: 'browser', methodId: 'openai:chatgpt-token-sharing' })[Symbol.asyncIterator]();
    assert.deepEqual(outcome(await login.next()), ['awaiting_user']);
    assert.deepEqual(await port.cancel({ attemptId: 'login:swept' }), { status: 'completed' },
      'OpenCode\'s 404 for the attempt confirms no cancel; the account it lists does');
    assert.deepEqual(outcome(await login.next()), ['completed']);
    assert.equal((await login.next()).done, true);
  } finally {
    await login?.return?.();
    await harness.dispose();
  }
  assert.deepEqual(late, [], 'the reader received the attempt\'s outcome, and nothing else reports it');
});

test('a start whose answer was lost on a spawned server fails only once that server, and the attempt it held, has stopped', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(),
    oauth: { 'openai:chatgpt-browser': { dropStart: true } } },
  { options: { limits: { loginPollIntervalMs: 20 } }, driverConfiguration: { credentials: 'harness-login' } });
  try {
    const port = harness.instance.adapter.authentication;
    assert.ok(port.kind === 'supported');
    const login = port.start({ attemptId: 'login:lost', flow: 'browser', methodId: 'openai:chatgpt-browser' })[Symbol.asyncIterator]();
    assert.deepEqual(outcome(await login.next()), ['failed', 'opencode_login_failed']);
    const server = harness.requests().filter((entry) => entry.kind === 'launch').at(-1)!;
    assert.equal(alive(server.pid as number), false, 'the login server had stopped before the failure was published');
    assert.deepEqual(await port.cancel({ attemptId: 'login:lost' }), { status: 'canceled' });
    assert.equal((await login.next()).done, true);
  } finally {
    await harness.dispose();
  }
});
