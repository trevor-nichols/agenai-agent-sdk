// ------------------------------------------------------------------------------------------------
//                codexControls.live.test.ts - Real Codex plan mode, steering and settings return (opt-in, paid) - Dependencies: Codex
// ------------------------------------------------------------------------------------------------

import '../support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import { CODEX_PROVIDER_DESCRIPTION } from '@agen-ai/provider-codex';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

import { liveDirectory, liveInstance, openLiveSession, removeAfterDispose, turnSummary } from './liveSupport.js';

const settings = readLiveSmokeSettings(CODEX_PROVIDER_DESCRIPTION.providerKey, {
  apiKeyVariables: CODEX_PROVIDER_DESCRIPTION.authentication.apiKey,
});
const live = settings.enabled ? settings : undefined;
const apiKey = process.env.OPENAI_API_KEY?.trim();
const routes = live?.credentials ?? 'harness-login';

test('the API-key route runs a plan turn, steers a running turn, and returns the session settings at close', {
  skip: !live ? settings.enabled ? false : settings.reason : routes === 'harness-login' ? 'API-key route not selected' : !apiKey ? 'OPENAI_API_KEY is not set' : false,
  timeout: live?.timeoutMs ? live.timeoutMs * 3 : undefined,
}, async (t) => {
  const started = Date.now();
  const diagnostics: string[] = [];
  const workingDirectory = await liveDirectory('agen-ai-codex-live-');
  const homePath = await liveDirectory('agen-ai-codex-home-');
  const disposeFirst = removeAfterDispose(t, [workingDirectory, homePath]);
  const { registry, instance } = await liveInstance(live!, { credentials: { apiKey: apiKey! }, homePath }, 'codex-live-controls',
    { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic.reasonCode); } });
  disposeFirst(registry);
  const signedIn = await instance.authenticationState!.read();
  const session = await openLiveSession(t, instance, workingDirectory,
    { approval_policy: 'never', sandbox_mode: 'workspace-write', ...(live!.model ? { model: live!.model } : {}) }, 'codex-live-controls-session');

  const plan: AgentEvent[] = [];
  const planned = session.startTurn({ turnId: parseAgentTurnId('codex-live-plan'), interactionMode: 'plan',
    parts: [{ type: 'text', text: 'In two short bullet points, how would you add a README to this empty directory? Do not run commands or edit files.' }] });
  for await (const output of planned.outputs) if (output.kind === 'event') plan.push(output.event);
  const planWarnings = plan.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []);

  const steered: AgentEvent[] = [];
  const execution = session.startTurn({ turnId: parseAgentTurnId('codex-live-steer'), interactionMode: 'default',
    parts: [{ type: 'text', text: 'Run the shell command `sleep 8`, then reply with one short sentence.' }] });
  let steer: unknown;
  for await (const output of execution.outputs) {
    if (output.kind !== 'event') continue;
    steered.push(output.event);
    if (steer === undefined && output.event.type === 'item.started' && output.event.payload.itemKind === 'command_execution') {
      assert.ok(session.steering.kind === 'supported');
      steer = await session.steering.steerTurn({ turnId: parseAgentTurnId('codex-live-steer'),
        parts: [{ type: 'text', text: 'When you reply, end your sentence with the word BANANA.' }] });
    }
  }
  assert.ok(await session.close({ reason: 'other' }) === undefined, 'Codex session cleanup completed.');

  const summary = {
    authentication: signedIn.method, plan: { ...turnSummary(plan), warnings: planWarnings }, steer, steered: turnSummary(steered), diagnostics,
    durationMs: Date.now() - started,
  };
  t.diagnostic(JSON.stringify(summary));
  assert.equal(summary.authentication, 'api_key');
  assert.equal(summary.plan.outcome, 'completed');
  assert.deepEqual(planWarnings.filter((code) => code === 'codex_plan_mode_not_restored'), []);
  assert.equal((steer as { status?: string } | undefined)?.status, 'delivered');
  assert.equal(summary.steered.outcome, 'completed');
  assert.deepEqual(diagnostics.filter((code) => code === 'codex_settings_not_restored'), []);
});
