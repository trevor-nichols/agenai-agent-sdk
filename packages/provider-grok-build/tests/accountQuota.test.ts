// ------------------------------------------------------------------------------------------------
//                accountQuota.test.ts - Explicit application-owned native billing credentials
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { GrokBuildCredentials } from '@agen-ai/provider-grok-build';
import { readGrokBuildFixture } from '@agen-ai/provider-grok-build/testing';
import { createGrokBuildAdapterHarness } from './support/grokBuildAdapterTestHarness.js';

const AUTH_COMMAND = 'fixture-auth-command-must-not-execute-here';
const BILLING_TOKEN = 'application-supplied-billing-test-token';
const recording = () => readGrokBuildFixture<{ examples: { exactNativeOutput: unknown } }>(
  'account-quota/grok-build.json',
).examples.exactNativeOutput;

for (const credentials of ['harness-login', { authProviderCommand: AUTH_COMMAND }] satisfies GrokBuildCredentials[]) {
  const mode = typeof credentials === 'string' ? 'logged-in' : 'external command';
  if (typeof credentials !== 'string') test(`Grok billing for the ${mode} route requires an application token`, async (t) => {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      provider: { credentials, fetch: async () => assert.fail('Billing must not run with no supplied token.') },
    });
    t.after(harness.cleanup);
    assert.deepEqual((await harness.instance).accountQuota, { kind: 'unsupported' });
    assert.deepEqual(harness.peer.launches, []);
  });

  test(`Grok billing for the ${mode} route uses only the explicit bearer and normalizes the recorded native response`, async (t) => {
    const calls: unknown[] = [];
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
      credentials,
      accountQuotaToken: async () => BILLING_TOKEN,
      now: () => new Date('2026-11-19T00:00:00.000Z'),
      fetch: async (input, init) => {
        calls.push([input, init?.method, init?.redirect, new Headers(init?.headers).get('authorization')]);
        return Response.json(recording());
      },
    } });
    t.after(harness.cleanup);
    const quota = (await harness.instance).accountQuota;
    assert.ok(quota.kind === 'query_and_observe');
    const snapshot = await quota.query({ signal: new AbortController().signal });
    assert.equal(snapshot.state, 'available');
    assert.deepEqual(snapshot.windows.map((window) => window.measurement), [{ kind: 'percentage', usedPercent: 37.5 }]);
    assert.deepEqual(calls, [['https://cli-chat-proxy.grok.com/v1/billing?format=credits', 'GET', 'error', `Bearer ${BILLING_TOKEN}`]]);
    assert.deepEqual(harness.peer.launches, []);
  });
}

test('API key billing is inapplicable even with an explicit quota token supplier', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    credentials: { apiKey: 'billing-api-key-fixture' },
    accountQuotaToken: async () => assert.fail('Token supplier was entered for inapplicable billing.'),
    fetch: async () => assert.fail('Billing was entered for inapplicable billing.'),
  } });
  t.after(harness.cleanup);
  const quota = (await harness.instance).accountQuota;
  assert.ok(quota.kind === 'query_and_observe');
  const snapshot = await quota.query({ signal: new AbortController().signal });
  assert.equal(snapshot.state, 'inapplicable');
});

test('Grok reads account quota over the harness login without exporting a token', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { credentials: 'harness-login', fetch: () => assert.fail('Account quota must stay on the native connection.') },
    script: { onRequest(frame) {
      if (frame.method === '_x.ai/billing') return recording() as import('@agen-ai/provider-grok-build/testing').GrokBuildJson;
    } },
  });
  t.after(harness.cleanup);
  const quota = (await harness.instance).accountQuota;
  assert.equal(quota.kind, 'query_and_observe');
  const snapshot = await quota.query({ signal: new AbortController().signal });
  assert.equal(snapshot.state, 'available');
  assert.deepEqual(snapshot.windows.map((window) => window.measurement), [{ kind: 'percentage', usedPercent: 37.5 }]);
  assert.deepEqual(harness.peer.received.map(({ method, params }) => method === 'authenticate' ? [method, params] : method),
    ['initialize', ['authenticate', { methodId: 'cached_token' }], '_x.ai/billing']);
  assert.equal(harness.peer.terminations.length, 1);
});

test('the registered application quota credential is scrubbed from a later Grok observation', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: {
      accountQuotaToken: async () => BILLING_TOKEN,
      fetch: async () => Response.json(recording()),
    },
    script: { async onPrompt(turn) {
      turn.notify('session/update', { sessionId: (turn.prompt.params as { sessionId: string }).sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Quota token ${BILLING_TOKEN} hidden.` },
      } });
      return { stopReason: 'end_turn' };
    } },
  });
  t.after(harness.cleanup);
  const quota = (await harness.instance).accountQuota;
  assert.equal(quota.kind, 'query_and_observe');
  assert.equal((await quota.query({ signal: new AbortController().signal })).state, 'available');
  const { grokBuildTurnCommand } = await import('./support/grokBuildAdapterTestHarness.js');
  const outputs = await Array.fromAsync((await harness.createSession()).startTurn(grokBuildTurnCommand()).outputs);
  assert.ok(JSON.stringify(outputs).includes('Quota token [REDACTED] hidden.'));
  assert.ok(!JSON.stringify(outputs).includes(BILLING_TOKEN));
});

test('the legacy Grok billing response derives the usage percentage and retains the reported reset', async (t) => {
  const legacy = readGrokBuildFixture<{ examples: { exactNativeOutput: import('@agen-ai/provider-grok-build/testing').GrokBuildJson } }>(
    'account-quota/grok-build-legacy.json',
  ).examples.exactNativeOutput;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { onRequest(frame) {
    if (frame.method === '_x.ai/billing') return legacy;
  } } });
  t.after(harness.cleanup);
  const quota = (await harness.instance).accountQuota;
  assert.equal(quota.kind, 'query_and_observe');
  const snapshot = await quota.query({ signal: AbortSignal.timeout(2_000) });
  assert.equal(snapshot.state, 'available');
  assert.equal(snapshot.windows.length, 1);
  assert.deepEqual(snapshot.windows[0]?.measurement, { kind: 'percentage', usedPercent: 2.46 });
  assert.equal(snapshot.windows[0]?.reset?.at, '2025-05-01T00:00:00Z');
});
