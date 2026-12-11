// ------------------------------------------------------------------------------------------------
//                compaction.ts - Claude's recorded /compact session, and an invocation of the compaction operation
// ------------------------------------------------------------------------------------------------

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

type Events = ClaudeCodeSdkFixture['events'];
export const config = loadClaudeCodeFixture('config');
const compact = loadClaudeCodeFixture('compact-resume-fork-compact');
export const recorded = (fixture: ClaudeCodeSdkFixture, action: string) => fixture.events.filter((event) =>
  event.kind === 'client_result' && String(event.action).split(':')[0] === action);
/** The session waits for a next prompt until it is closed. */
export const open = (events: Events): Events => [...events.filter((event) => event.kind !== 'end'), { kind: 'client', action: 'push_user', message: {} }];
/** Claude's recorded command list, then its recorded /compact session. */
export const compacting: ClaudeCodeSdkFixture = { scenario: 'compact', events: open([...recorded(config, 'supportedCommands'), ...compact.events]) };

export function invocation(id: string, revision: number, instructions?: string) {
  return {
    invocation: { invocationId: parseAgentOperationInvocationId(id), operationId: parseAgentOperationId('compact-context'), expectedRevision: revision,
      values: instructions === undefined ? [] : [{ fieldId: 'instructions' as never, fieldKind: 'text' as const, value: instructions }] },
    observationTurnId: parseAgentTurnId(id),
  };
}

export const eventsOf = (outputs: readonly AgentProviderOutput[]): AgentEvent[] =>
  outputs.flatMap((output) => (output.kind === 'event' ? [output.event] : []));

/** An output's event type, `lifecycle` for a lifecycle output. */
export const typeOf = (output: AgentProviderOutput) => (output.kind === 'event' ? output.event.type : output.kind);
