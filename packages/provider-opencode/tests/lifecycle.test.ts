// ------------------------------------------------------------------------------------------------
//                lifecycle.test.ts - Any OpenCode version, session-scoped failures, process-group stop
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { isDeepStrictEqual } from 'node:util';

import type { OpenCodeDiagnostic, OpenCodeSessionMarker } from '../src/node/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import {
  createOpenCodeHarness,
  ofType,
  openCodeResumableSession,
  openCodeTurn,
  OPENCODE_TEST_INSTANCE,
  OPENCODE_TEST_KEY,
  OPENCODE_TEST_SESSION,
  OPENCODE_TEST_SESSION_ID,
  runOpenCodeTurn,
  select,
  until,
  type OpenCodeHarness,
} from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';
import { alive } from './support/processes.js';

const NOISE = 'opencode: fatal: provider rejected key {secret} at /home/member/.local/share/opencode/auth.json';

/** The one diagnostic: OpenCode's exit facts and log location, none of what it printed. */
function assertOneDiagnostic(diagnostics: readonly OpenCodeDiagnostic[], harness: OpenCodeHarness, reasonCode: string, exitCode: number): void {
  assert.equal(diagnostics.length, 1, JSON.stringify(diagnostics.map((diagnostic) => diagnostic.reasonCode)));
  const text = JSON.stringify(diagnostics[0]);
  assert.ok(!text.includes(OPENCODE_TEST_KEY) && !text.includes('provider rejected key') && !text.includes('auth.json'));
  assert.deepEqual(diagnostics[0], { reasonCode, exitCode, signal: null, stdoutBytes: diagnostics[0]!.stdoutBytes,
    stderrBytes: NOISE.replace('{secret}', OPENCODE_TEST_KEY).length + 1, harnessLogs: [`${harness.home}/.local/share/opencode/log`] });
}

test('any installed OpenCode version runs: readiness reports it, past recorded evidence with an advisory', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], version: '3.4.0' });
  try {
    const readiness = await harness.checkReadiness();
    assert.equal(readiness.status, 'ready');
    assert.equal(readiness.version, '3.4.0');
    assert.equal((readiness.diagnostics.data as { compatibilityAdvisory?: { code: string } }).compatibilityAdvisory?.code,
      'opencode_version_newer_than_recorded');
    const session = await harness.createSession();
    const events = await runOpenCodeTurn(session, openCodeTurn('Work'), (request) => select(request, 'once'));
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});

test('an OpenCode whose `--version` fails still runs: readiness is ready with an advisory, the probe is reported once, sessions open', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], failVersion: true, noise: NOISE },
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const readiness = await harness.checkReadiness();
    const advisory = (readiness.diagnostics.data as { compatibilityAdvisory?: { code: string } }).compatibilityAdvisory;
    assert.deepEqual([readiness.status, readiness.version, advisory?.code], ['ready', undefined, 'opencode_version_unreported']);
    await until(() => diagnostics.length > 0, 'the diagnostic');
    await delay(100);
    // The probe runs without credentials, so OpenCode's noise names none.
    const printed = Buffer.byteLength(`${NOISE.replace('{secret}', '')}\n`);
    assert.deepEqual(diagnostics, [{ reasonCode: 'opencode_version_probe_exited', exitCode: 1, signal: null, stderrBytes: printed,
      stdoutBytes: printed, harnessLogs: [`${harness.home}/.local/share/opencode/log`] }]);
    const session = await harness.createSession();
    const events = await runOpenCodeTurn(session, openCodeTurn('Work'), (request) => select(request, 'once'));
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});

test('a server whose /api/info leaves out its version still runs, spawned or attached: the API answered, the version is advisory', { timeout: 30_000 }, async () => {
  for (const open of [createOpenCodeHarness, createOpenCodeAttachHarness]) {
    const harness = await open({ events: ['native-turn'], infoWithoutVersion: true });
    try {
      assert.equal((await harness.instance.checkReadiness()).status, 'ready', open.name);
      const session = await harness.createSession();
      const events = await runOpenCodeTurn(session, openCodeTurn('Work'), (request) => select(request, 'once'));
      assert.equal(events.at(-1)?.type, 'turn.completed', open.name);
    } finally {
      await harness.dispose();
    }
  }
});

test('OpenCode exiting mid-turn ends that turn as uncertain, logged once without its output', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], exitAfterEvent: 'evt_1eeafaa10001egOXTY2xtOBzQ0', noise: NOISE },
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    await assert.rejects(runOpenCodeTurn(session, openCodeTurn('Work')), { name: 'ProviderTurnUncertaintyError' });
    await until(() => diagnostics.length > 0, 'the diagnostic');
    assertOneDiagnostic(diagnostics, harness, 'opencode_process_exited', 3);
  } finally {
    await harness.dispose();
  }
});

test('OpenCode that stops answering mid-turn and is seen exiting only later, past the exit grace, is reported as exited, once', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], exitAfterEvent: 'evt_1eeafaa10001egOXTY2xtOBzQ0', exitDelayMs: 800, noise: NOISE },
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    await assert.rejects(runOpenCodeTurn(session, openCodeTurn('Work')), { name: 'ProviderTurnUncertaintyError' });
    await until(() => diagnostics.length > 0, 'the diagnostic', 5_000);
    assertOneDiagnostic(diagnostics, harness, 'opencode_process_exited', 3);
  } finally {
    await harness.dispose();
  }
});

test('OpenCode exiting while idle is logged once and the session restarts it for the next turn', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], exitWhenIdleMs: 50, noise: NOISE, sessions: openCodeResumableSession() },
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Work', '1'), (request) => select(request, 'once'));
    await until(() => diagnostics.some(({ reasonCode }) => reasonCode === 'opencode_process_exited'), 'the exit');
    // Whether the exit, 50 ms into OpenCode's idleness, cuts a configuration read short depends on when each lands: one it
    // cut did not finish and says so, once (the next test makes it certain).
    const late = diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_credential_read_late');
    assert.ok(late.length <= 1, JSON.stringify(diagnostics.map(({ reasonCode }) => reasonCode)));
    assertOneDiagnostic(diagnostics.filter((diagnostic) => !late.includes(diagnostic)), harness, 'opencode_process_exited', 3);
    const events = await runOpenCodeTurn(session, openCodeTurn('Work again', '2'), (request) => select(request, 'once'));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    assert.equal(harness.requests().filter((entry) => entry.kind === 'launch').length, 2);
  } finally {
    await harness.dispose();
  }
});

test('OpenCode exiting as the provider reads its catalogs after a turn is logged once: the catalogs left unread are that exit, and '
  + 'the configuration read it cut short did not finish', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  // Every configuration read after the handshake's is held, so one is always unanswered when the agents' read after the turn
  // exits, whichever a loaded machine sent first.
  const harness = await createOpenCodeHarness({ events: ['native-turn'], noise: NOISE, catalogReads: { '/api/agent': [{}, { exit: true }] },
    configReads: [{}, ...Array.from({ length: 4 }, () => ({ delayMs: 5_000 }))] }, { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Work', '1'), (request) => select(request, 'once'));
    await until(() => diagnostics.length > 1, 'the diagnostics');
    // Past the exit's grace, within which a catalog read OpenCode's exit cut short is taken for that exit.
    await delay(1_000);
    const late = diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_credential_read_late');
    assert.equal(late.length, 1, JSON.stringify(diagnostics.map(({ reasonCode }) => reasonCode)));
    assertOneDiagnostic(diagnostics.filter((diagnostic) => !late.includes(diagnostic)), harness, 'opencode_process_exited', 3);
  } finally {
    await harness.dispose();
  }
});

test('a turn that restarts OpenCode, whose subagents\' list the new server refuses, says so in a warning as well as a diagnostic', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  // Each server OpenCode starts reads the scenario afresh: the restarted one refuses its first subagents' list.
  const harness = await createOpenCodeHarness({ events: ['native-turn'], exitWhenIdleMs: 50, sessions: openCodeResumableSession(),
    sessionListReads: [{ status: 503 }] } as never,
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Work', '1'), (request) => select(request, 'once'));
    // The exit itself, not the configuration read it may cut short, which says so first.
    await until(() => diagnostics.some(({ reasonCode }) => reasonCode === 'opencode_process_exited'), 'the exit');
    const events = await runOpenCodeTurn(session, openCodeTurn('Work again', '2'), (request) => select(request, 'once'));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    await until(() => diagnostics.some(({ reasonCode }) => reasonCode === 'opencode_ancestry_read_late'), 'the ancestry diagnostic');
    assert.deepEqual(ofType(events, 'runtime.warning').map(({ payload }) => payload.code).filter((code) => code === 'opencode_ancestry_read_late'),
      ['opencode_ancestry_read_late']);
  } finally {
    await harness.dispose();
  }
});

test('OpenCode failing to start fails only the session request, logged once without its output', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], failStartup: true, noise: NOISE },
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    await assert.rejects(harness.createSession(), (error: Error) => !JSON.stringify(error, Object.getOwnPropertyNames(error)).includes(OPENCODE_TEST_KEY));
    await until(() => diagnostics.length > 0, 'the diagnostic');
    assertOneDiagnostic(diagnostics, harness, 'opencode_process_exited_during_startup', 2);
    assert.equal((await harness.checkReadiness()).status, 'ready', 'readiness never starts OpenCode');
  } finally {
    await harness.dispose();
  }
});

test('closing a session stops OpenCode, its children and theirs, and is not a failure', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], spawnChild: true },
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Work'), (request) => select(request, 'once'));
    const processes = () => harness.requests().filter((entry) => ['launch', 'child', 'grandchild'].includes(String(entry.kind)));
    await until(() => processes().length === 3, 'OpenCode\'s child to report its own child');
    const pids = processes().map((entry) => entry.pid as number);
    assert.deepEqual(processes().map((entry) => entry.kind), ['launch', 'child', 'grandchild']);
    assert.ok(pids.every(alive));
    await session.close({ reason: 'other' });
    await until(() => !pids.some(alive), 'OpenCode, its child and its grandchild to stop');
    await delay(50);
    assert.deepEqual(diagnostics, []);
  } finally {
    await harness.dispose();
  }
});

test('an OpenCode the provider cannot stop fails the close and is reported once', { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { options: {
    limits: { serverStartTimeoutMs: 10_000, terminationGraceMs: 100 },
    // OpenCode left in the application's own process group: the provider's group signals cannot reach it.
    spawn: (command, args, options) => spawn(command, args, { ...options, detached: false }),
    onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); },
  } });
  let pid = 0;
  try {
    const session = await harness.createSession();
    pid = harness.requests().find((entry) => entry.kind === 'launch')?.pid ?? 0;
    await assert.rejects(async () => session.close({ reason: 'other' }), { reasonCode: 'opencode_process_termination_failed' });
    await until(() => diagnostics.length > 0, 'the diagnostic', 1_000);
    await delay(100);
    assert.deepEqual(diagnostics.map((diagnostic) => [diagnostic.reasonCode, diagnostic.exitCode, diagnostic.signal]),
      [['opencode_process_termination_failed', null, null]]);
  } finally {
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    await until(() => !pid || !alive(pid), 'OpenCode to stop');
    await harness.dispose();
  }
});

/** MS005's Hostd marker, as a binding's `sessionMarker`. */
const hostdMarker: OpenCodeSessionMarker = {
  write: ({ instanceId, sessionId }) => ({ agenai: { schemaVersion: 3, format: 'opencode-native', harnessRevision: 4, policyGeneration: 7, instanceId, sessionId } }),
  check(metadata, identity) {
    const marker = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).agenai : undefined;
    if (!isDeepStrictEqual(marker, hostdMarker.write(identity).agenai)) throw new Error('opencode_session_marker_incompatible');
  },
};

for (const [label, metadata] of [
  ['an earlier Hostd marker', { agenai: { schemaVersion: 2, instanceId: OPENCODE_TEST_INSTANCE, sessionId: OPENCODE_TEST_SESSION_ID } }],
  ['no marker (the member\'s own OpenCode session)', undefined],
] as const) {
  test(`a session with ${label} is not resumed`, async () => {
    const harness = await createOpenCodeHarness({ events: ['native-turn'], sessions: openCodeResumableSession(metadata) },
      { options: { sessionMarker: hostdMarker } });
    try {
      await assert.rejects(harness.resumeSession(), { reasonCode: 'opencode_session_marker_refused' });
      assert.ok(!harness.requests().some((entry) => entry.method === 'POST'), 'nothing was sent to the session');
    } finally {
      await harness.dispose();
    }
  });
}

test('without a session marker any OpenCode session resumes, including one made in OpenCode\'s own client', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], sessions: openCodeResumableSession() });
  try {
    const session = await harness.resumeSession();
    assert.equal(session.binding.conversationId, OPENCODE_TEST_SESSION);
    const events = await runOpenCodeTurn(session, openCodeTurn('Work'), (request) => select(request, 'once'));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    assert.ok(!harness.requests().some((entry) => entry.path === '/api/session' && entry.method === 'POST'), 'no new session was created');
  } finally {
    await harness.dispose();
  }
});
