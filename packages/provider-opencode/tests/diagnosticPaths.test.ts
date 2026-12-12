// ------------------------------------------------------------------------------------------------
//                diagnosticPaths.test.ts - Every OpenCode launch path and unknown event reaches onDiagnostic once (D34, D36)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { OPENCODE_RECORDINGS, readOpenCodeRecording, type OpenCodeScriptedScenario } from '../src/testing/index.js';
import { createAttachedOpenCodeInstance } from './support/attachHarness.js';
import {
  createOpenCodeHarness,
  openCodeSelectedConfiguration,
  openCodeSyntheticTurn,
  openCodeTurn,
  OPENCODE_TEST_KEY,
  OPENCODE_TEST_SESSION,
  OPENCODE_TEST_SESSION_ID,
  runOpenCodeTurn,
  until,
  type OpenCodeHarness,
} from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';

function authentication(harness: OpenCodeHarness) {
  const port = harness.instance.adapter.authentication;
  if (port.kind !== 'supported') throw new Error('authentication unsupported');
  return port;
}

/** Each path an instance starts OpenCode for besides sessions, run once while OpenCode cannot start. */
const paths: readonly (readonly [string, Partial<OpenCodeScriptedScenario>, (harness: OpenCodeHarness) => Promise<void>])[] = [
  ['a catalog probe', { failStartup: true }, async (harness) => { await harness.instance.configuration!.listConfiguration(); }],
  // The login lists its methods through a catalog probe, which starts OpenCode first.
  ['a login', { failStartupAfter: 1 }, async (harness) => {
    const codes: unknown[] = [];
    for await (const output of authentication(harness).start({ attemptId: 'attempt-1', flow: 'device_code', methodId: 'opencode:device' })) {
      if (output.kind === 'authentication') codes.push(output.progress.error?.code);
    }
    assert.deepEqual(codes, ['opencode_login_failed']);
  }],
  ['a sign-out', { failStartup: true }, async (harness) => {
    const result = await authentication(harness).signOut?.();
    assert.deepEqual([result?.status, result?.error?.code], ['failed', 'opencode_sign_out_unavailable']);
  }],
];

for (const [label, scenario, run] of paths) {
  test(`${label} whose OpenCode cannot start reports exactly one diagnostic`, { timeout: 30_000 }, async () => {
    const diagnostics: OpenCodeDiagnostic[] = [];
    const harness = await createOpenCodeHarness({ events: ['native-turn'], ...scenario },
      { driverConfiguration: { credentials: 'harness-login' }, options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
    try {
      await run(harness);
      await until(() => diagnostics.length > 0, 'the diagnostic');
      await delay(300);
      assert.deepEqual(diagnostics.map((diagnostic) => [diagnostic.reasonCode, diagnostic.exitCode]), [['opencode_process_exited_during_startup', 2]]);
    } finally {
      await harness.dispose();
    }
  });
}

test('a session whose OpenCode cannot be spawned at all reports exactly one diagnostic', { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  // Node's spawn throws, rather than emitting `error`, for failures such as E2BIG.
  const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { options: {
    spawn: () => { throw Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG' }); },
    onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); },
  } });
  try {
    await assert.rejects(harness.createSession());
    await until(() => diagnostics.length > 0, 'the diagnostic');
    await delay(300);
    assert.deepEqual(diagnostics, [{ reasonCode: 'opencode_process_spawn_failed', exitCode: null, signal: null, stderrBytes: 0 }]);
  } finally {
    await harness.dispose();
  }
});

test('an attached server without OpenCode 2\'s API is reported once by each readiness check, refused opening and catalog probe', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const notOpenCode = createServer((_request, response) => { response.writeHead(404).end(); });
  await new Promise<void>((resolve) => notOpenCode.listen(0, '127.0.0.1', resolve));
  const attached = await createAttachedOpenCodeInstance({ url: `http://127.0.0.1:${(notOpenCode.address() as AddressInfo).port}`,
    options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    assert.equal((await attached.instance.checkReadiness()).status, 'unavailable');
    await assert.rejects(async () => attached.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: tmpdir(),
      configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined }), { message: 'opencode_provider_unavailable' });
    await attached.instance.configuration!.listConfiguration();
    await until(() => diagnostics.length >= 4, 'readiness, the refused opening and the catalog probe to report');
    await delay(100);
    // The status OpenCode's API document does not list for `/api/info` is reported once for the instance, without content.
    assert.deepEqual(diagnostics, [
      { reasonCode: 'opencode_value_unrecognized', exitCode: null, signal: null, stderrBytes: 0, valuePath: 'server.info:httpStatus' },
      ...Array.from({ length: 3 }, () => ({ reasonCode: 'opencode_api_unavailable', exitCode: null, signal: null, stderrBytes: 0 })),
    ]);
  } finally {
    await attached.dispose();
    await new Promise((resolve) => notOpenCode.close(resolve));
  }
});

test('every event type in the shipped recordings is one the provider knows', { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const recorded = OPENCODE_RECORDINGS.flatMap((name) => readOpenCodeRecording(name).map(({ event }) => ({ event })));
  // An unknown type after every recorded event marks the end of the replay.
  const harness = await createOpenCodeHarness({ events: [[...recorded, { event: { type: 'replay.finished', data: {} } }]] },
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    await harness.createSession();
    await until(() => diagnostics.length > 0, 'the end of the replay');
    await delay(100);
    assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.eventType), ['replay.finished']);
  } finally {
    await harness.dispose();
  }
});

test('an event type the provider does not know is ignored and reported once per type for the instance, without its content', { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const data = { sessionID: OPENCODE_TEST_SESSION, note: OPENCODE_TEST_KEY };
  const turn = openCodeSyntheticTurn([
    { event: { type: 'session.hologram.projected', data } },
    { event: { type: 'session.hologram.projected', data } },
    { event: { type: 'workspace.weather.changed', data } },
  ]);
  const harness = await createOpenCodeHarness({ events: [turn] }, { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    // Each session runs its own OpenCode, which replays the turn from its start.
    for (const turnId of ['1', '2']) {
      const session = await harness.createSession();
      const last = (await runOpenCodeTurn(session, openCodeTurn('Work', turnId))).at(-1);
      assert.ok(last?.type === 'turn.completed' && last.payload.outcome === 'completed');
      await session.close({ reason: 'other' });
    }
    await until(() => diagnostics.length >= 2, 'the diagnostics');
    await delay(100);
    assert.deepEqual(diagnostics, ['session.hologram.projected', 'workspace.weather.changed'].map((eventType) =>
      ({ reasonCode: 'opencode_event_unrecognized', exitCode: null, signal: null, stderrBytes: 0, eventType })));
  } finally {
    await harness.dispose();
  }
});
