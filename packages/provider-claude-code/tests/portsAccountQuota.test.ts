// ------------------------------------------------------------------------------------------------
//                portsAccountQuota.test.ts - Claude's plan rate limits for the user's own login (D29, D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { loadClaudeCodeFixture, writeScriptedClaude, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { FAKE_API_KEY, openTestInstance, temporaryDirectory } from './support/harness.js';

const config = loadClaudeCodeFixture('config');
/** Claude's `/usage` data for a Max subscription, shaped as the installed SDK's SDKControlGetUsageResponse. */
const SUBSCRIPTION_USAGE = {
  session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 312, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 42, resets_at: '2026-11-20T18:00:00.000Z' },
    seven_day: { utilization: 13.5, resets_at: '2026-11-25T09:00:00.000Z' },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: null, resets_at: null },
    model_scoped: [{ display_name: 'Fable', utilization: 7, resets_at: '2026-11-25T09:00:00.000Z' }],
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
  },
  behaviors: null,
};
const usageRead = (result: unknown): ClaudeCodeSdkFixture => ({ scenario: 'usage', events: [{ kind: 'client_result', action: 'usage', result }] });

async function signedIn(t: Parameters<typeof temporaryDirectory>[0], account: 'subscription' | 'loggedOut') {
  const directory = await temporaryDirectory(t);
  const claude = await writeScriptedClaude(join(directory, 'bin'), { home: join(directory, '.claude'), account });
  return { credentials: 'harness-login' as const, pathToClaudeCodeExecutable: claude.path,
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude') } };
}

const read = (instance: Awaited<ReturnType<typeof openTestInstance>>['instance']) => {
  const quota = instance.accountQuota;
  assert.equal(quota.kind, 'query_and_observe');
  if (quota.kind !== 'query_and_observe') throw new Error('Account quota is queried.');
  return Promise.resolve(quota.query({ signal: new AbortController().signal }));
};

test('a subscription login reports each plan window Claude reports, with its utilization and reset', async (t) => {
  const { instance, sdk } = await openTestInstance(t, [usageRead(SUBSCRIPTION_USAGE)], await signedIn(t, 'subscription'));
  const snapshot = await read(instance);
  assert.equal(snapshot.state, 'available');
  if (snapshot.state !== 'available') return;
  assert.equal(snapshot.planLabel, 'max');
  assert.deepEqual(snapshot.windows.map((window) => [window.windowId.split(':')[0], window.label, window.measurement]), [
    ['five_hour', '5-hour limit', { kind: 'percentage', usedPercent: 42 }],
    ['seven_day', 'Weekly limit', { kind: 'percentage', usedPercent: 13.5 }],
    ['seven_day_sonnet', 'Weekly limit (Sonnet)', { kind: 'unknown' }],
    ['model_scoped', 'Fable', { kind: 'percentage', usedPercent: 7 }],
  ]);
  assert.equal(snapshot.windows[0]!.reset?.at, '2026-11-20T18:00:00.000Z');
  assert.equal(snapshot.windows[2]!.reset, undefined);
  assert.deepEqual(snapshot.allowance, { included: 'unknown', extra: 'unavailable', reserve: 'unknown' });
  assert.deepEqual(sdk.received.controls.find((control) => control.action === 'usage')?.args, [{ skipBehaviors: true }]);
  assert.ok(sdk.received.controls.some((control) => control.action === 'close'), 'the usage query was closed');
});

test('Claude\'s answer that plan limits do not apply is inapplicable', async (t) => {
  const recorded = config.events.find((event) => event.kind === 'client_result' && event.action === 'usage')!;
  const { instance } = await openTestInstance(t, [usageRead(recorded.result)], await signedIn(t, 'subscription'));
  assert.equal((await read(instance)).state, 'inapplicable');
});

test('a signed-out Claude Code needs authentication, and no query starts', async (t) => {
  const { instance, sdk } = await openTestInstance(t, [], await signedIn(t, 'loggedOut'));
  assert.equal((await read(instance)).state, 'authentication_required');
  assert.equal(sdk.received.options.length, 0);
});

test('the API-key route has no plan quota and starts no query', async (t) => {
  const { instance, sdk } = await openTestInstance(t, [], { credentials: { apiKey: FAKE_API_KEY } });
  assert.equal((await read(instance)).state, 'inapplicable');
  assert.equal(sdk.received.options.length, 0);
});
