// ------------------------------------------------------------------------------------------------
//                codexLogin.live.test.ts - Codex's own logins started and canceled in a throwaway home (opt-in) - Dependencies: Codex
// ------------------------------------------------------------------------------------------------

import '../support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { CODEX_PROVIDER_DESCRIPTION } from '@agen-ai/provider-codex';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

import { liveDirectory, liveInstance, removeAfterDispose } from './liveSupport.js';

const settings = readLiveSmokeSettings(CODEX_PROVIDER_DESCRIPTION.providerKey, {
  apiKeyVariables: CODEX_PROVIDER_DESCRIPTION.authentication.apiKey,
});
const live = settings.enabled ? settings : undefined;
const skipReason = settings.enabled ? undefined : settings.reason;

/** Starts one login, waits for Codex to ask for the user, cancels it natively and drains the attempt. */
async function startAndCancel(
  authentication: Extract<Awaited<ReturnType<typeof liveInstance>>['instance']['adapter']['authentication'], { kind: 'supported' }>,
  flow: 'device_code' | 'browser',
) {
  const controller = new AbortController();
  const attemptId = `codex-live-${flow}-${Date.now()}`;
  const iterator = authentication.start({ attemptId, flow, signal: controller.signal })[Symbol.asyncIterator]();
  const outputs: AgentProviderOutput[] = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    outputs.push(next.value);
    if (next.value.kind === 'authentication') break;
  }
  const waiting = outputs.at(-1);
  const cancel = waiting?.kind === 'authentication' && waiting.progress.status === 'awaiting_user'
    ? await authentication.cancel({ attemptId, reason: 'user_requested' }) : undefined;
  controller.abort();
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    outputs.push(next.value);
  }
  return { outputs, waiting, cancel };
}

test("Codex's own device-code and browser logins start and cancel in a throwaway home", {
  skip: !live ? skipReason : live.credentials === 'api-key' ? 'Logged-in route not selected' : false,
  timeout: live?.timeoutMs,
}, async (t) => {
  const homePath = await liveDirectory('agen-ai-codex-login-home-');
  const disposeFirst = removeAfterDispose(t, [homePath]);
  const { registry, instance } = await liveInstance(live!, { homePath, catalogWorkingDirectory: homePath }, 'codex-live-login');
  disposeFirst(registry);

  const readiness = await instance.checkReadiness();
  assert.equal(readiness.status, 'missing_credentials');
  assert.equal(readiness.reason?.code, 'codex_login_required');
  assert.equal(instance.adapter.authentication.kind, 'supported');
  if (instance.adapter.authentication.kind !== 'supported') return;

  for (const flow of ['device_code', 'browser'] as const) {
    const { outputs, waiting, cancel } = await startAndCancel(instance.adapter.authentication, flow);
    const progress = waiting?.kind === 'authentication' ? waiting.progress : undefined;
    const statuses = outputs.flatMap((output) => output.kind === 'authentication' ? [output.progress.status] : [output.kind]);
    const reported = outputs.flatMap((output) => output.kind === 'authentication' ? [output.progress.status] : []);
    t.diagnostic(JSON.stringify({
      flow, statuses, cancel: cancel?.status, error: progress?.error?.code,
      verificationHost: progress?.verificationUrl ? new URL(progress.verificationUrl).host : undefined, userCodePresent: progress?.userCode !== undefined,
    }));
    // A browser login that cannot listen on its local callback port (another Codex may hold it) fails here with Codex's reason.
    assert.equal(progress?.status, 'awaiting_user', `${flow} login did not reach the user: ${progress?.error?.code ?? progress?.status ?? 'no progress'}`);
    assert.match(progress?.verificationUrl ?? '', /^https:\/\//u);
    if (flow === 'device_code') assert.ok(progress?.userCode);
    assert.deepEqual(cancel, { status: 'canceled' });
    assert.match(reported.join(' '), /^(?:awaiting_user )+canceled$/u, `${flow} login was not reported waiting for the user and then canceled`);
    const after = await instance.checkReadiness();
    t.diagnostic(JSON.stringify({ flow, readinessAfterCancel: after.reason?.code ?? after.status }));
    assert.equal(after.status, 'missing_credentials', `${flow} login's cancellation left readiness ${after.status}`);
    assert.equal(after.reason?.code, 'codex_login_required');
  }
  t.diagnostic(JSON.stringify({ version: readiness.version, readiness: readiness.reason?.code }));
  assert.equal(existsSync(join(homePath, 'auth.json')), false, 'a canceled login stores nothing');
});
