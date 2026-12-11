// ------------------------------------------------------------------------------------------------
//                requestsFixtures.ts - Recorded sessions with one prompt changed, for the request tests
// ------------------------------------------------------------------------------------------------

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestInstance, openTestSession } from './harness.js';

export function mutate(name: string, change: (fixture: { events: Record<string, any>[] }) => void): ClaudeCodeSdkFixture {
  const fixture = structuredClone(loadClaudeCodeFixture(name)) as unknown as { events: Record<string, any>[] };
  change(fixture);
  return fixture as unknown as ClaudeCodeSdkFixture;
}

export async function withFixture(t: Parameters<typeof openTestInstance>[0], fixture: ClaudeCodeSdkFixture | string,
  options: Partial<ClaudeCodeProviderOptions> = {}) {
  const { sdk, instance, directory } = await openTestInstance(t, [fixture], options);
  const { session } = await openTestSession(instance, directory);
  return { sdk, session };
}

/** The events of one type, in order. */
export function eventsOf(events: readonly AgentEvent[], type: string): AgentEvent[] {
  return events.filter((event) => event.type === type);
}
