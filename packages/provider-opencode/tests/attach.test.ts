// ------------------------------------------------------------------------------------------------
//                attach.test.ts - An `opencode serve` the application runs, used as it runs (MS009-D5)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { OpenCodeConfigurationError, type OpenCodeDiagnostic } from '../src/node/index.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createAttachedOpenCodeInstance, createOpenCodeAttachHarness } from './support/attachHarness.js';
import {
  ofType,
  openCodeSelectedConfiguration,
  openCodeSyntheticTurn,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  OPENCODE_TEST_SESSION_ID,
  runOpenCodeTurn,
  select,
  until,
} from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';

const sessionID = OPENCODE_TEST_SESSION;
const OTHER_ROOT = 'ses_other_client_root0001';

for (const password of [undefined, 'attach-password-0001']) {
  test(`an attached server ${password ? 'with' : 'without'} a password is used as it runs: nothing is spawned, readiness reports its own version`, { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], version: '2.1.7' }, password === undefined ? {} : { password });
    try {
      const readiness = await harness.instance.checkReadiness();
      assert.deepEqual([readiness.status, readiness.version, (readiness.diagnostics.data as { server?: string }).server], ['ready', '2.1.7', 'attach']);
      await harness.createSession();
      const records = harness.requests();
      assert.deepEqual(records.filter((entry) => entry.kind === 'launch').map((entry) => entry.pid), [harness.server().pid],
        'the only OpenCode process is the application\'s own server');
      assert.ok(!records.some((entry) => entry.kind === 'version'), 'no `opencode --version` probe ran');
      assert.equal(records.filter((entry) => entry.method === 'POST' && entry.path === '/api/session').length, 1);
    } finally {
      await harness.dispose();
    }
  });
}

test('a recorded OpenCode turn on an attached server maps as on a spawned one, each request located in the session\'s directory', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'] });
  try {
    const session = await harness.createSession();
    const events = await runOpenCodeTurn(session, openCodeTurn('Inspect the workspace and update notes'), (request) => select(request, 'once'));
    const tools = ofType(events, 'item.completed').map((event) => event.payload).filter((item) => item.itemKind !== 'assistant_message');
    assert.deepEqual(tools.map((item) => [item.itemKind, item.status,
      item.itemKind === 'file_change' ? item.details?.changes : item.itemKind === 'command_execution' ? item.details : null]), [
      ['dynamic_tool_call', 'completed', null],
      ['dynamic_tool_call', 'completed', null],
      ['dynamic_tool_call', 'completed', null],
      ['command_execution', 'completed', { commandSummary: 'ls -la src', workingPath: '.', exitCode: 0, durationMs: 6 }],
      ['file_change', 'completed', [{ path: 'src/math.ts', changeKind: 'modified' }]],
      ['file_change', 'failed', [{ path: 'notes.md', changeKind: 'created' }]],
    ]);
    assert.deepEqual(harness.requests().filter((entry) => entry.path?.endsWith('/reply')).map((entry) => entry.body),
      [{ decision: 'once' }, { decision: 'once' }, { decision: 'once' }]);
    const unlocated = harness.requests().filter((entry) => entry.kind === 'request' && !['/api/info', '/api/event'].includes(entry.path)
      && entry.query['location[directory]'] !== harness.workspace);
    assert.deepEqual(unlocated, []);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});

test('another client\'s root session on the same server reaches nothing, and its permission and question get no reply', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ sessions: { [OTHER_ROOT]: { id: OTHER_ROOT } }, events: [openCodeSyntheticTurn([
    { event: { type: 'permission.asked', data: { id: 'per_other_client', sessionID: OTHER_ROOT, action: 'shell', resources: ['rm -rf build'], save: [] } } },
    { event: { type: 'form.created', data: { form: { id: 'frm_other_client', sessionID: OTHER_ROOT, title: 'Questions', metadata: { kind: 'question' },
      fields: [{ key: 'q0', title: 'Proceed?', type: 'boolean' }] } } } },
    { event: { type: 'session.text.started', data: { sessionID: OTHER_ROOT, assistantMessageID: 'msg_other_text', ordinal: 0 } } },
    { event: { type: 'session.text.started', data: { sessionID, assistantMessageID: 'msg_own_text', ordinal: 0 } } },
    { event: { type: 'session.text.ended', data: { sessionID, assistantMessageID: 'msg_own_text', ordinal: 0, text: 'Done.' } } },
  ])] });
  try {
    const session = await harness.createSession();
    const events = await runOpenCodeTurn(session, openCodeTurn('Work'));
    await until(() => harness.requests().some((entry) => entry.method === 'GET' && entry.path === `/api/session/${OTHER_ROOT}`),
      'the provider to ask OpenCode where the session belongs');
    await delay(100);
    await session.close({ reason: 'other' });
    assert.deepEqual(ofType(events, 'request.opened'), []);
    assert.deepEqual(ofType(events, 'item.started').map((event) => event.payload.itemKind), ['assistant_message']);
    assert.deepEqual(harness.requests().filter((entry) => entry.path?.startsWith(`/api/session/${OTHER_ROOT}/`)), []);
    const last = events.at(-1);
    assert.ok(last?.type === 'turn.completed' && last.payload.outcome === 'completed');
  } finally {
    await harness.dispose();
  }
});

test('an idle close reads OpenCode\'s active and pending lists, and the attached server still answers after disposal', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'] });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Work'), (request) => select(request, 'once'));
    const before = harness.requests().length;
    await session.close({ reason: 'other' });
    await harness.instance.dispose();
    assert.deepEqual(harness.requests().slice(before).map((entry) => `${entry.method} ${entry.path}`),
      ['GET /api/session/active', `GET /api/session/${sessionID}/permission`, `GET /api/session/${sessionID}/form`]);
    const response = await fetch(`${harness.server().url}/api/info`);
    assert.deepEqual([response.status, ((await response.json()) as { pid: number }).pid], [200, harness.server().pid]);
  } finally {
    await harness.dispose();
  }
});

test('a restarted attached server can resume a session while the previous close still owes its lost interrupt', { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const text = { sessionID, assistantMessageID: 'msg_attach_text', ordinal: 0 };
  const turns: readonly OpenCodeRecordedEvent[] = [
    ...openCodeSyntheticTurn([{ event: { type: 'session.text.started', data: text } }], 'msg_attach_first').slice(0, -1),
    ...openCodeSyntheticTurn([], 'msg_attach_second'),
  ];
  const harness = await createOpenCodeAttachHarness({ persistReplay: true, events: [turns] },
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); }, limits: { serverStartTimeoutMs: 1_000, closeTimeoutMs: 700, disposeTimeoutMs: 1_600 } } });
  try {
    const session = await harness.createSession();
    const outputs = session.startTurn(openCodeTurn('Work', '1')).outputs[Symbol.asyncIterator]();
    for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
      if (next.value.kind === 'event' && next.value.event.type === 'item.started') break;
    }
    await harness.server().stop();
    await assert.rejects((async () => { for (let next = await outputs.next(); !next.done; next = await outputs.next()); })(),
      { name: 'ProviderTurnUncertaintyError' });
    await until(() => diagnostics.length > 0, 'the diagnostic');
    assert.deepEqual(diagnostics, [{ reasonCode: 'opencode_event_stream_failed', exitCode: null, signal: null, stderrBytes: 0 }]);
    await assert.rejects(Promise.resolve(session.close({ reason: 'other' })), { name: 'OpenCodeTeardownError' },
      'nothing confirms the execution OpenCode was running has stopped');

    await assert.rejects(harness.resumeSession(), { message: 'opencode_provider_unavailable' });
    await harness.restartServer();
    await assert.rejects(Promise.resolve(session.close({ reason: 'other' })), {
      reasonCode: 'opencode_close_deadline_exceeded', owed: ['session.interrupt'],
    });
    assert.equal(harness.requests().filter((entry) => entry.path === `/api/session/${sessionID}/interrupt`).length, 1);
    const resumed = await harness.resumeSession();
    const events = await runOpenCodeTurn(resumed, openCodeTurn('Work again', '2'));
    const last = events.at(-1);
    assert.ok(last?.type === 'turn.completed' && last.payload.outcome === 'completed');
    assert.equal(harness.requests().filter((entry) => entry.method === 'POST' && entry.path === '/api/session').length, 1,
      'the resumed session is OpenCode\'s original one');
    // The first close's interrupt, sent while OpenCode was stopped, has no answer, and an attached server's exit is never
    // observed: it stays owed, and disposal's return at its deadline names it (item 7).
    const disposal = await Promise.resolve(harness.instance.dispose()).then(() => undefined, (error: unknown) => error as { owed?: unknown });
    assert.deepEqual(disposal?.owed, ['session.interrupt']);
  } finally {
    await harness.dispose().catch(() => undefined);
  }
});

test('binaryPath, homePath, credentials and env configure a process attach mode never starts, and are refused by name', async () => {
  const fields: Readonly<Record<string, unknown>> = {
    binaryPath: '/usr/local/bin/opencode', homePath: '/srv/opencode-home',
    credentials: { providerEnv: { OPENAI_API_KEY: 'sk-attach-refused-0001' } }, env: { PATH: '/usr/bin:/bin' },
  };
  for (const [field, value] of Object.entries(fields)) {
    for (const placement of [{ driverConfiguration: { [field]: value } }, { options: { [field]: value } }]) {
      await assert.rejects(createAttachedOpenCodeInstance({ url: 'http://127.0.0.1:4096', ...placement }),
        (error: Error & { code?: string; cause?: { cause?: unknown } }) => {
          assert.equal(error.code, 'invalid_instance_configuration');
          assert.ok(error.cause?.cause instanceof OpenCodeConfigurationError, `${field} in ${Object.keys(placement)[0]}`);
          assert.equal(error.cause.cause.message, `${field} configures a process the provider does not start in attach mode.`);
          return true;
        });
    }
  }
});

test('a URL whose server does not answer OpenCode 2\'s /api/info is unavailable and opens no session', async () => {
  const notOpenCode = createServer((_request, response) => { response.writeHead(404).end(); });
  await new Promise<void>((resolve) => notOpenCode.listen(0, '127.0.0.1', resolve));
  const attached = await createAttachedOpenCodeInstance({ url: `http://127.0.0.1:${(notOpenCode.address() as AddressInfo).port}` });
  try {
    const readiness = await attached.instance.checkReadiness();
    assert.deepEqual([readiness.status, readiness.reason?.code], ['unavailable', 'opencode_api_unavailable']);
    await assert.rejects(async () => attached.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: tmpdir(),
      configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined }), { message: 'opencode_provider_unavailable' });
  } finally {
    await attached.dispose();
    await new Promise((resolve) => notOpenCode.close(resolve));
  }
});
