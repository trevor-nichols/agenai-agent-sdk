// ------------------------------------------------------------------------------------------------
//                learningBudget.test.ts - The learning budget counts waiting on reads, never Claude Code's start (checklist 6)
// ------------------------------------------------------------------------------------------------
// An opening's reads (the files before Claude starts, Claude's report after its handshake) share one
// budget. A slow start or handshake between them draws nothing from it, so reads that answer at once
// finish, with no warning, however long Claude took to start.

import assert from 'node:assert/strict';
import test from 'node:test';

import { createClaudeCodeCredentialGuard } from '../src/node/credentials.js';
import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import { createClaudeCodeLearning } from '../src/node/learning.js';
import { createClaudeCodeProcessInputs } from '../src/node/processInputs.js';
import { claudeCodeReportRead } from '../src/node/reportLearning.js';
import { openTestInstance, openTestSession, temporaryDirectory } from './support/harness.js';
import { until } from './support/learning.js';

test('a refresh protects returned values before header policy settles and reports a late policy failure', async () => {
  const guard = createClaudeCodeCredentialGuard([], { always: true })!;
  const learning = createClaudeCodeLearning(guard);
  const policy = Promise.withResolvers<void>();
  const value = 'synthetic-refresh-value-001';
  let finished = false;
  const refresh = learning.refresh(async (_unreadable, _locked, _learn, _wait, trackPolicy) => {
    trackPolicy?.(policy.promise);
    return [claudeCodeDeclaredSecret(value)];
  }).finally(() => { finished = true; });
  try {
    await until(() => guard.protects(value));
    assert.equal(finished, false);
  } finally {
    policy.reject(new Error('unavailable policy'));
  }
  assert.equal(await refresh, 'unfinished');
});

test('only the opening report accounts for a late startup policy error', async (t) => {
  const home = await temporaryDirectory(t);
  const env = { HOME: home, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_MANAGED_SETTINGS_PATH: home };
  const inputs = createClaudeCodeProcessInputs({ env, cwd: home }, () => undefined);
  const learning = createClaudeCodeLearning(createClaudeCodeCredentialGuard([], { always: true })!);
  const policy = Promise.withResolvers<boolean>();
  const budget = learning.budget();
  const startup = inputs.startupSettings(() => undefined);
  startup.trackPolicy(policy.promise);
  const sources = [{ source: 'policySettings', policyOrigin: 'remote', settings: {} }];
  const query = { getSettings: async () => ({ effective: {}, sources }), mcpServerStatus: async () => [] };
  const hooks = { status: () => undefined, waiting: () => undefined, read: () => undefined };
  const opening = claudeCodeReportRead(() => query, inputs, {
    ...hooks,
    read() { policy.resolve(false); },
  });
  assert.equal(await budget.wait(opening), 'unfinished');
  const next = claudeCodeReportRead(() => query, inputs, hooks);
  assert.equal(await learning.budget().wait(next), 'learned');
});

test('a handshake slower than the whole budget leaves the reads after it their budget: no credentials_unsettled diagnostic', { timeout: 30_000 }, async (t) => {
  const { instance, directory, diagnostics } = await openTestInstance(t, ['structured-output'], { limits: { credentialReadMs: 1_500 } }, {
    holdReads: (action) => (action === 'initializationResult' ? new Promise<void>((resolve) => { setTimeout(resolve, 2_500); }) : undefined),
  });
  const { session } = await openTestSession(instance, directory);
  await session.close({ reason: 'shutdown' });
  assert.deepEqual(diagnostics.map((entry) => (entry as { reasonCode?: string }).reasonCode).filter((code) => code === 'claude_code_credentials_unsettled'), []);
});
