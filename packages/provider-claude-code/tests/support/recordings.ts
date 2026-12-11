// ------------------------------------------------------------------------------------------------
//                recordings.ts - Recorded Claude Code sessions, edited for a single case
// ------------------------------------------------------------------------------------------------

import type { AgentCollaborationNode, AgentEvent } from '@agen-ai/agent-protocol';
import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

export type RecordedEvent = Record<string, any>;

/** A recording with its events cloned and changed (or replaced) by `change`. */
export function editedRecording(name: string, change: (events: RecordedEvent[]) => RecordedEvent[] | void): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture(name);
  const events = structuredClone(fixture.events) as unknown as RecordedEvent[];
  return { ...fixture, events: change(events) ?? events } as unknown as ClaudeCodeSdkFixture;
}

export const collaborationNodes = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'collaboration.updated')
  .map((event) => (event.payload as { node: AgentCollaborationNode }).node);

export const SUBAGENT_TASK = 'task_background';

/** A frame of the background subagent: its own agent id and its parent tool use. */
export function subagentFrame(message: RecordedEvent): RecordedEvent {
  return { kind: 'message', message: { agent_id: SUBAGENT_TASK, parent_tool_use_id: 'toolu_background', ...message } };
}

/**
 * One recorded turn of `subagents` reduced to a background agent that is still running when the turn ends;
 * `after` frames follow the result (a bare object is a system message), `secondTurn` frames run in a second prompt.
 */
export function backgroundAgent(after: readonly RecordedEvent[], taskType = 'local_agent', secondTurn: readonly RecordedEvent[] = []): ClaudeCodeSdkFixture {
  const base = loadClaudeCodeFixture('subagents');
  const find = (test: (message: RecordedEvent) => boolean) =>
    structuredClone(base.events.find((event) => test((event.message ?? {}) as RecordedEvent))!) as RecordedEvent;
  const push = structuredClone(base.events.find((event) => event.kind === 'client' && event.action === 'push_user')!) as RecordedEvent;
  const init = find((message) => message.subtype === 'init');
  const result = find((message) => message.type === 'result');
  const session = init.message.session_id as string;
  const framed = (entry: RecordedEvent): RecordedEvent => {
    if (entry.kind) return entry.kind === 'message' ? { ...entry, message: { session_id: session, ...entry.message } } : entry;
    return { kind: 'message', message: { type: 'system', session_id: session, ...entry } };
  };
  result.message.user_message_uuids = [push.message.uuid];
  return { scenario: 'background-agent', events: [push, init,
    { kind: 'message', message: { type: 'assistant', uuid: '00000000-0000-4000-8000-00000000a001', session_id: session, parent_tool_use_id: null,
      message: { id: 'msg_background', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_background', name: 'Agent',
        input: { description: 'Background check', prompt: 'Sleep briefly, then report.', subagent_type: 'general-purpose', run_in_background: true } }] } } },
    framed({ subtype: 'task_started', task_id: SUBAGENT_TASK, run_id: 'run-1', task_type: taskType, tool_use_id: 'toolu_background',
      description: 'Background check', prompt: 'Sleep briefly, then report.', subagent_type: 'general-purpose' }),
    { kind: 'message', message: { type: 'user', uuid: '00000000-0000-4000-8000-00000000a002', session_id: session, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_background', content: 'Async agent launched.' }] },
      tool_use_result: { status: 'async_launched' } } },
    result, ...after.map(framed), ...nextTurn(secondTurn.map(framed), push, result), { kind: 'end' }] } as unknown as ClaudeCodeSdkFixture;
}

/** A second prompt in the same recorded session: its frames, then a result naming it. */
function nextTurn(frames: readonly RecordedEvent[], push: RecordedEvent, result: RecordedEvent): RecordedEvent[] {
  if (frames.length === 0) return [];
  const uuid = '00000000-0000-4000-8000-00000000b001';
  const second = structuredClone(result);
  second.message.user_message_uuids = [uuid];
  second.message.uuid = '00000000-0000-4000-8000-00000000b002';
  return [{ ...push, message: { ...push.message, uuid } }, ...frames, second];
}
