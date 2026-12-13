// ------------------------------------------------------------------------------------------------
//                diagnostics.test.ts - OpenCode failures as exit facts, and OpenCode's stderr as the application asks
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import {
  createOpenCodeHarness,
  openCodeSyntheticTurn,
  openCodeTurn,
  OPENCODE_TEST_KEY,
  OPENCODE_TEST_SESSION,
  until,
} from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';
import { alive } from './support/processes.js';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
/** Multi-byte characters, so a count of characters differs from a count of bytes. */
const NOISE = 'opencode: fatal ✗ provider rejected key {secret}';
const STDERR = `opencode: indexing workspace ✓\n${'warn: language server is slow to start\n'.repeat(100)}`;

test('a failed start reports one diagnostic of exit facts and byte counts, none of what OpenCode printed', { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], failStartup: true, noise: NOISE },
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const failure: unknown = await harness.createSession().then(() => assert.fail('OpenCode started'), (error: unknown) => error);
    await until(() => diagnostics.length > 0, 'the diagnostic');
    await delay(300);
    const printed = Buffer.byteLength(`${NOISE.replace('{secret}', OPENCODE_TEST_KEY)}\n`);
    assert.deepEqual(diagnostics, [{ reasonCode: 'opencode_process_exited_during_startup', exitCode: 2, signal: null,
      stderrBytes: printed, stdoutBytes: printed, harnessLogs: [`${harness.home}/.local/share/opencode/log`] }]);
    for (let link = failure; link instanceof Error; link = link.cause) {
      const text = JSON.stringify(link, Object.getOwnPropertyNames(link));
      assert.ok(!text.includes(OPENCODE_TEST_KEY) && !text.includes('provider rejected key'), link.name);
    }
  } finally {
    await harness.dispose();
  }
});

test('closing a session mid-turn reports no failure diagnostic', { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const text = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_close_text', ordinal: 0 };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([{ event: { type: 'session.text.started', data: text } }]).slice(0, -1)] },
    { options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    const outputs = session.startTurn(openCodeTurn('Wait')).outputs[Symbol.asyncIterator]();
    for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
      if (next.value.kind === 'event' && next.value.event.type === 'item.started') break;
    }
    const [launch] = harness.requests().filter((entry) => entry.kind === 'launch');
    await session.close({ reason: 'other' });
    await outputs.return?.();
    await until(() => !alive(launch?.pid), 'OpenCode to stop');
    await delay(500);
    assert.deepEqual(diagnostics, []);
  } finally {
    await harness.dispose();
  }
});

test('a stderr callback receives every byte OpenCode wrote', { timeout: 30_000 }, async () => {
  const chunks: Uint8Array[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], stderr: STDERR }, { options: { stderr: (chunk) => chunks.push(Buffer.from(chunk)) } });
  try {
    await harness.createSession();
    await until(() => Buffer.concat(chunks).length >= Buffer.byteLength(STDERR), 'OpenCode\'s stderr');
    assert.equal(Buffer.concat(chunks).toString('utf8'), STDERR);
  } finally {
    await harness.dispose();
  }
});

test('with stderr \'inherit\', OpenCode\'s stderr reaches the application\'s own stderr', { timeout: 60_000 }, () => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'tests/support/inheritStderr.ts', STDERR],
    { cwd: PACKAGE, encoding: 'utf8', timeout: 45_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, STDERR);
});
