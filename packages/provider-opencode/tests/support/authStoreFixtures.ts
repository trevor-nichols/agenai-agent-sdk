// ------------------------------------------------------------------------------------------------
//                authStoreFixtures.ts - Shared OpenCode homes, account catalogs and login helpers
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderOutput, type ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../../src/index.js';
import { openCodeRecordingPath } from '../../src/testing/index.js';
import type { OpenCodeHarness } from './harness.js';
import { openCodeTestDriver } from './openCodeDriver.js';

export const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
export const options = { limits: { loginPollIntervalMs: 20, serverStartTimeoutMs: 10_000 } };

/** One OpenAI account and an Anthropic one; OpenCode's default model is OpenAI's. */
export function integrations() {
  const connections: Record<string, unknown[]> = {
    openai: [{ type: 'credential', id: 'cred_openai_key', label: 'OpenAI', method: 'key' }],
    anthropic: [{ type: 'credential', id: 'cred_anthropic', label: 'Anthropic', method: 'key' }],
  };
  return { ...catalogs.integrations, data: catalogs.integrations.data.map((entry: { id: string }) => ({ ...entry, connections: connections[entry.id] ?? [] })) };
}
export const providers = { data: [...catalogs.providers.data, { id: 'anthropic', integrationID: 'anthropic', name: 'Anthropic' }] };
export function port(instance: ValidatedMaterializedAgentProviderInstance) {
  const authentication = instance.adapter.authentication;
  assert.ok(authentication.kind === 'supported' && authentication.signOut);
  return { ...authentication, signOut: authentication.signOut };
}
export const login = (instance: ValidatedMaterializedAgentProviderInstance, attemptId: string, methodId = 'openai:chatgpt-browser') =>
  port(instance).start({ attemptId, flow: 'browser', methodId })[Symbol.asyncIterator]();
export const outcome = (output: IteratorResult<AgentProviderOutput>) =>
  output.value?.kind === 'authentication' ? [output.value.progress.status, output.value.progress.error?.code].filter(Boolean) : [];
export const calls = (requests: readonly Readonly<Record<string, any>>[], method: string, prefix: string) =>
  requests.filter((entry) => entry.kind === 'request' && entry.method === method && entry.path.startsWith(prefix)).map((entry) => entry.path).sort();

export function switchDefaultToAnthropic(harness: OpenCodeHarness) {
  const scenario = join(harness.root, 'bin', 'opencode-peer', 'scenario.json');
  writeFileSync(scenario, JSON.stringify({ ...JSON.parse(readFileSync(scenario, 'utf8')), defaultModel: { id: 'model', providerID: 'anthropic' } }));
}

/** A second instance on the harness's OpenCode binary and home, so on the same auth store. */
export async function sameHome(harness: OpenCodeHarness) {
  const instanceId = parseAgentInstanceId('opencode-same-home');
  const registry = await createAgentProviderRegistry({ drivers: [openCodeTestDriver(options)], definitions: [{
    providerKey: OPENCODE_PROVIDER_KEY, instanceId,
    driverConfiguration: { binaryPath: join(harness.root, 'bin', 'opencode'), env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: harness.home } },
  }] });
  return { instance: registry.requireInstance(instanceId), dispose: () => registry.dispose() };
}

export async function completeLogin(instance: ValidatedMaterializedAgentProviderInstance, attemptId: string, methodId?: string) {
  const attempt = login(instance, attemptId, methodId);
  try {
    assert.deepEqual(outcome(await attempt.next()), ['awaiting_user']);
    assert.deepEqual(outcome(await attempt.next()), ['completed']);
  } finally {
    await attempt.return?.();
  }
}
