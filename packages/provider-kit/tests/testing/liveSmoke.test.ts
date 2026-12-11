// ------------------------------------------------------------------------------------------------
//                liveSmoke.test.ts - Live harness execution remains explicit and route-specific
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readLiveSmokeSettings } from '../../src/testing/index.js';

test('live smoke requires acknowledgement and honors a selected provider list', () => {
  assert.deepEqual(readLiveSmokeSettings('codex', { env: { AGEN_AI_LIVE_SMOKE: 'true' } }), {
    enabled: false, reason: 'Set AGEN_AI_LIVE_SMOKE=1 to run paid live smokes.',
  });
  assert.equal(readLiveSmokeSettings('codex', {
    env: { AGEN_AI_LIVE_SMOKE: '1', AGEN_AI_LIVE_SMOKE_PROVIDERS: 'opencode, grok_build' },
  }).enabled, false);
});

test('live smoke reads workspace, route, model, timeout, login interaction and executable override', (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'provider-kit-live-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const binaryPath = join(workspace, 'claude');
  const settings = readLiveSmokeSettings('claude_code', { env: {
    AGEN_AI_LIVE_SMOKE: '1',
    AGEN_AI_LIVE_SMOKE_PROVIDERS: 'codex, claude_code',
    AGEN_AI_LIVE_SMOKE_WORKSPACE: workspace,
    AGEN_AI_LIVE_SMOKE_KEEP: '1',
    AGEN_AI_LIVE_SMOKE_TIMEOUT_MS: '12000',
    AGEN_AI_LIVE_SMOKE_CREDENTIALS: 'api-key',
    AGEN_AI_LIVE_SMOKE_MODEL: 'fixture-model',
    AGEN_AI_LIVE_SMOKE_LOGIN_FLOW: 'terminal',
    AGEN_AI_CLAUDE_CODE_EXECUTABLE: binaryPath,
    ANTHROPIC_API_KEY: 'synthetic-key-fixture',
  } });
  assert.deepEqual(settings, {
    enabled: true, credentials: 'api-key', keepWorkspace: true, timeoutMs: 12_000,
    workspace, model: 'fixture-model', loginFlow: 'terminal', binaryPath,
  });
});

test('credential-route defaults depend on the selected vendor key name', () => {
  const env = { AGEN_AI_LIVE_SMOKE: '1', OPENAI_API_KEY: 'fixture', CUSTOM_PROVIDER_API_KEY: 'fixture' };
  assert.deepEqual(readLiveSmokeSettings('grok_build', { env }), {
    enabled: true, credentials: 'harness-login', keepWorkspace: false, timeoutMs: 300_000,
  });
  assert.deepEqual(readLiveSmokeSettings('codex', { env }), {
    enabled: true, credentials: 'both', keepWorkspace: false, timeoutMs: 300_000,
  });
  assert.deepEqual(readLiveSmokeSettings('opencode', { env, apiKeyVariables: ['CUSTOM_PROVIDER_API_KEY'] }), {
    enabled: true, credentials: 'both', keepWorkspace: false, timeoutMs: 300_000,
  });
});

test('malformed live settings return a field-specific skip reason without echoing the value', () => {
  for (const [key, value, reason] of [
    ['AGEN_AI_LIVE_SMOKE_WORKSPACE', 'relative/path', 'AGEN_AI_LIVE_SMOKE_WORKSPACE must name an existing absolute directory.'],
    ['AGEN_AI_LIVE_SMOKE_TIMEOUT_MS', '1e7', 'AGEN_AI_LIVE_SMOKE_TIMEOUT_MS must be a positive millisecond timer duration.'],
    ['AGEN_AI_LIVE_SMOKE_CREDENTIALS', 'token', 'AGEN_AI_LIVE_SMOKE_CREDENTIALS must be api-key, harness-login, or both.'],
    ['AGEN_AI_LIVE_SMOKE_LOGIN_FLOW', 'oauth-token', 'AGEN_AI_LIVE_SMOKE_LOGIN_FLOW must be device_code, browser, or terminal.'],
    ['AGEN_AI_CODEX_BINARY', 'relative/codex', 'The harness executable override must be an absolute path.'],
  ] as const) {
    assert.deepEqual(readLiveSmokeSettings('codex', { env: { AGEN_AI_LIVE_SMOKE: '1', [key]: value } }), {
      enabled: false, reason,
    });
  }
});
