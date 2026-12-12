// ------------------------------------------------------------------------------------------------
//                signInRoutes.ts - OpenCode's sign-in through the runtime's registry or the driver's own instance, attached or spawned - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import type { ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../../src/index.js';
import type { OpenCodeProviderOptions } from '../../src/node/index.js';
import { openCodeRecordingPath, type OpenCodeScriptedScenario } from '../../src/testing/index.js';
import { createOpenCodeAttachHarness } from './attachHarness.js';
import { createOpenCodeHarness, OPENCODE_TEST_INSTANCE, untilOpenCodeDisposed } from './harness.js';
import { openCodeTestDriver } from './openCodeDriver.js';

export type OpenCodeServerMode = 'attached' | 'spawned';

export const OPENCODE_SIGN_IN_LIMITS = Object.freeze({ serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 2800,
  disposeTimeoutMs: 3600, loginPollIntervalMs: 20 });

/** OpenCode's recorded integrations. */
export const recordedIntegrations = () => JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations;

/** `mode`'s server through the runtime's registry, or with `raw` through the driver's own instance. */
export async function openCodeSignIn(mode: OpenCodeServerMode, raw: boolean, scenario: OpenCodeScriptedScenario, options: OpenCodeProviderOptions) {
  if (mode === 'spawned') {
    const harness = await createOpenCodeHarness(scenario, { native: raw, options, driverConfiguration: { credentials: 'harness-login' } });
    return { instance: harness.instance, requests: harness.requests, dispose: harness.dispose };
  }
  const peer = await createOpenCodeAttachHarness(scenario, { options });
  if (!raw) return { instance: peer.instance, requests: peer.requests, dispose: peer.dispose };
  const driven = await openCodeTestDriver(options).materialize({ providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE,
    driverConfiguration: { server: { kind: 'attach', url: peer.server().url } } });
  return {
    instance: driven as unknown as ValidatedMaterializedAgentProviderInstance,
    requests: peer.requests,
    async dispose() {
      try { await untilOpenCodeDisposed(driven); } finally { await peer.dispose(); }
    },
  };
}

export function openCodeAuthentication(instance: ValidatedMaterializedAgentProviderInstance) {
  const authentication = instance.adapter.authentication;
  assert.ok(authentication.kind === 'supported');
  return authentication;
}
