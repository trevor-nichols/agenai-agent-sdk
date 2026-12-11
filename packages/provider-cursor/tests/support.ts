// ------------------------------------------------------------------------------------------------
//                support.ts - Public Cursor driver and replay test harness
// ------------------------------------------------------------------------------------------------

import { parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId,
  type AgentEvent } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderOutput, type AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';
import './support/isolatedHome.mjs';
import type { AgentOptions } from '@cursor/sdk';
import { CURSOR_PROVIDER_KEY } from '../src/index.js';
import { createCursorProviderDriver, type CursorProviderOptions } from '../src/node/index.js';
import { cursorSdkCallCensus } from './support/sdkCallCensus.js';

export const definition = { providerKey: CURSOR_PROVIDER_KEY, instanceId: parseAgentInstanceId('cursor:test'), driverConfiguration: {} };
export const selected = { kind: 'selected', revision: parseAgentConfigurationRevisionId('selected:default'), catalogRevision: 1, selections: [] } as const;
export const sessionInput = {
  sessionId: parseAgentSessionId('session:cursor'), workingDirectory: '/workspace',
  configuration: selected, onBindingCreated() {},
};
export const turn = {
  turnId: parseAgentTurnId('turn:cursor'), interactionMode: 'plan',
  parts: [{ type: 'text', text: ' Use native tools.\n' }],
} as const satisfies AgentProviderStartTurnInput;
export const fakeKey = 'CURSOR_FIXTURE_KEY_NOT_REAL_3819';

export async function collect(outputs: AsyncIterable<AgentProviderOutput>) {
  const result: AgentProviderOutput[] = [];
  for await (const output of outputs) result.push(output);
  return result;
}

// A port the test hands the provider goes through the run-time sent-call census.
export async function open(options: CursorProviderOptions) {
  const port = options.sdk;
  const driver = createCursorProviderDriver({ credentials: { apiKey: fakeKey }, ...options,
    ...(port ? { sdk: async () => cursorSdkCallCensus(await port()) } : {}) });
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  const instance = registry.requireInstance(definition.instanceId);
  return { registry, instance };
}

export function events(outputs: readonly AgentProviderOutput[]): AgentEvent[] {
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
}

export function nativeOptions(options: Partial<AgentOptions> | undefined) {
  if (!options?.local) return options;
  const { onConnectionStateChange, ...local } = options.local;
  return { ...options, local: { ...local, ...(onConnectionStateChange ? { onConnectionStateChange: 'observer' } : {}) } };
}
