// ------------------------------------------------------------------------------------------------
//                loginWriteOwnership.test.ts - OAuth start settlement belongs to the public sign-in
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import type { OpenCodeDiagnostic, OpenCodeDiagnosticSink } from '../src/node/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, until } from './support/harness.js';
import { alive } from './support/processes.js';

const login = { attemptId: 'login:reset', flow: 'browser', methodId: 'openai:chatgpt-browser' } as const;
const scenario = { events: ['native-turn'], oauth: { [login.methodId]: { dropStart: true } } } as const;

function observeStartReports() {
  const outcomes: OpenCodeDiagnostic['outcome'][] = [];
  const onDiagnostic: OpenCodeDiagnosticSink = (row) => {
    if (row.reasonCode === 'opencode_write_settled_unawaited' && row.operation === 'integration.connect.oauth') {
      outcomes.push(row.outcome);
    }
  };
  return { outcomes, onDiagnostic };
}

test('a sign-in waits for its spawned server to stop after the OAuth start response resets', async () => {
  const { outcomes, onDiagnostic } = observeStartReports();
  const harness = await createOpenCodeHarness(scenario, {
    options: { onDiagnostic }, driverConfiguration: { credentials: 'harness-login' },
  });
  try {
    const port = harness.instance.adapter.authentication;
    assert.equal(port.kind, 'supported');
    const reader = port.start(login)[Symbol.asyncIterator]();
    const terminal = await reader.next();
    assert.equal(terminal.done, false);
    assert.equal(terminal.value.kind, 'authentication');
    assert.equal(terminal.value.progress.status, 'failed');
    assert.equal(terminal.value.progress.error?.code, 'opencode_login_failed');
    const requests = harness.requests();
    assert.deepEqual(requests.filter(({ method, path }) => method === 'POST' && path === '/api/integration/openai/connect/oauth')
      .map(({ body }) => body), [{ methodID: 'chatgpt-browser' }]);
    const server = requests.filter(({ kind }) => kind === 'launch').at(-1);
    assert.ok(typeof server?.pid === 'number');
    assert.equal(alive(server.pid), false);
    assert.deepEqual(await reader.next(), { done: true, value: undefined });
    await setImmediate();
    assert.deepEqual(outcomes, [], 'the reader was waiting for this settlement');
  } finally {
    await harness.dispose();
  }
});

test('a sign-in that left after a reset reports the OAuth start once when follow-up evidence arrives', async () => {
  const { outcomes, onDiagnostic } = observeStartReports();
  const harness = await createOpenCodeAttachHarness(scenario, { options: { onDiagnostic } });
  try {
    const port = harness.instance.adapter.authentication;
    assert.equal(port.kind, 'supported');
    const reader = port.start(login)[Symbol.asyncIterator]();
    await assert.rejects(reader.next(), { reasonCode: 'opencode_login_start_unconfirmed' });
    assert.deepEqual(await reader.next(), { done: true, value: undefined });
    assert.deepEqual(await port.cancel({ attemptId: login.attemptId }), { status: 'accepted' });
    assert.deepEqual(outcomes, [], 'the live process still holds the unanswered start');

    await harness.server().stop();
    await harness.restartServer();
    assert.deepEqual(await port.cancel({ attemptId: login.attemptId }), { status: 'canceled' });
    await until(() => outcomes.length > 0, 'the departed sign-in’s write report');
    assert.deepEqual(await port.cancel({ attemptId: login.attemptId }), { status: 'canceled' });
    await setImmediate();
    assert.deepEqual(outcomes, ['decided']);
  } finally {
    await harness.dispose();
  }
});
