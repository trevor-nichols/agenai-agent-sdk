// ------------------------------------------------------------------------------------------------
//                protectionScope.test.ts - Protection is truthful per directory, and an aborted opening's held output warns (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration, until } from './support/harness.js';

test('a clean configuration read for one directory leaves another directory\'s incomplete protection incomplete', async () => {
  const untraced = openCodeConfigurationScene({ written: { formatter: { f: { command: ['fmt'], environment: { '{env:EXP_KEY_TOKEN}': '1' } } } },
    report: openCodeProjectReport({ formatter: { f: { command: ['fmt'], environment: { 'key-token-value-0001': '1' } } } }) });
  const clean = openCodeConfigurationScene({ written: { formatter: { f: { command: ['fmt'], environment: { FMT_VALUE: '{env:EXP_FMT}' } } } },
    report: openCodeProjectReport({ formatter: { f: { command: ['fmt'], environment: { FMT_VALUE: 'fmt-value-0001' } } } }) });
  try {
    const guard = await openCodeGuardAfter(untraced, 'attach');
    await guard.observeReports({ configuration: clean.report }, { directory: clean.project });
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced', 'ambient_credentials_untraced'] });
  } finally {
    untraced.dispose();
    clean.dispose();
  }
});

test('an opening aborted while its first configuration read is held releases what that read held with a content-free warning',
  { timeout: 30_000 }, async () => {
    const diagnostics: OpenCodeDiagnostic[] = [];
    const harness = await createOpenCodeHarness({ events: [], configReads: [{ delayMs: 600_000 }] } as never, {
      options: { limits: { requestTimeoutMs: 10_000, serverStartTimeoutMs: 10_000 }, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) },
      driverConfiguration: { credentials: 'harness-login' } });
    try {
      const abort = new AbortController();
      const opening = Promise.resolve(harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
        configuration: openCodeSelectedConfiguration(), signal: abort.signal, onBindingCreated: () => undefined }));
      void opening.catch(() => undefined);
      await until(() => harness.requests().some((entry) => entry.kind === 'request' && entry.path === '/api/config'), 'the configuration read');
      await delay(200);
      abort.abort();
      await assert.rejects(opening);
      await until(() => diagnostics.some(({ reasonCode }) => reasonCode === 'opencode_credential_read_late'), 'the warning', 200);
    } finally {
      await harness.dispose();
    }
  });
