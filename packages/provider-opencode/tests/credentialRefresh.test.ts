// ------------------------------------------------------------------------------------------------
//                credentialRefresh.test.ts - Output waits for a credential set refresh in flight, stderr included (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, until } from './support/harness.js';

const SECRET = 'test-value-0000-late-stderr-fake';
const LATE = { id: 'latecomer', name: 'Latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] };
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_late_stderr', ordinal: 0 };

test('stderr OpenCode writes while its late catalog is being read waits for the read and has the new variable replaced, in order', { timeout: 60_000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-late-stderr-')));
  const written: string[] = [];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'integration.updated', data: { integrationID: 'latecomer' } } },
    { stderrText: `upstream refused ${SECRET}\n` },
    { stderrText: 'retrying\n' },
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.ended', data: { ...message, text: 'Done.' } } },
  ] as never)], lateIntegrations: [LATE], lateIntegrationsDelayMs: 600 } as never, {
    options: { stderr: (chunk: Uint8Array) => { written.push(Buffer.from(chunk).toString('utf8')); } },
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: SECRET } },
  });
  try {
    await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    await until(() => written.join('').includes('retrying'), 'the stderr OpenCode wrote is forwarded');
    assert.equal(written.join(''), 'upstream refused [REDACTED]\nretrying\n');
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
