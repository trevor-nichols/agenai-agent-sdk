// ------------------------------------------------------------------------------------------------
//                learningTurns.ts - Recordings for the reads before the native step they protect
// ------------------------------------------------------------------------------------------------
// structured-output with its text replaced, native-turn reloading before its first prompt or withdrawing that prompt after a
// reload, and readers of a turn's warnings and an instance's diagnostics (tests/learningReads.test.ts,
// tests/learningControls.test.ts).

import type { AgentEvent } from '@agen-ai/agent-protocol';
import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

export const PLACEHOLDER = '[REDACTED]';
export const code = (event: AgentEvent) => (event.type === 'runtime.warning' ? event.payload.code : event.type);
export const reasons = (diagnostics: unknown[]) => diagnostics.map((entry) => (entry as { reasonCode?: string }).reasonCode);

/** structured-output's turn with its text replaced. */
export function echoing(text: string): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture('structured-output');
  let first = true;
  return { ...fixture, events: fixture.events.flatMap((event) => {
    const message = event.message as { type?: string; event?: { delta?: { type?: string; text?: string } } } | undefined;
    if (message?.type !== 'stream_event' || message.event?.delta?.type !== 'text_delta') return [event];
    if (!first) return [];
    first = false;
    return [{ ...event, message: { ...message, event: { ...message.event, delta: { ...message.event.delta, text } } } }];
  }) } as ClaudeCodeSdkFixture;
}

export const system = (session: string, subtype: string, extra: object) =>
  ({ kind: 'message', message: { type: 'system', subtype, session_id: session, uuid: crypto.randomUUID(), ...extra } });

/** native-turn, with Claude reloading its commands just before its first Bash prompt. */
export function reloadingBeforePrompt(): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture('native-turn');
  const events = fixture.events as unknown as Record<string, any>[];
  const prompt = events.findIndex((event) => event.kind === 'can_use_tool');
  const session = events.find((event) => event.message?.subtype === 'init')!.message.session_id as string;
  return { ...fixture, events: [...events.slice(0, prompt), system(session, 'commands_changed', { commands: [] }), ...events.slice(prompt)] } as unknown as ClaudeCodeSdkFixture;
}

/** native-turn up to its first Bash prompt, which Claude then withdraws itself after a reload and more frames than the output bound. */
export function withdrawnDuringRead(): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture('native-turn');
  const events = fixture.events as unknown as Record<string, any>[];
  const prompt = events.findIndex((event) => event.kind === 'can_use_tool');
  const session = events.find((event) => event.message?.subtype === 'init')!.message.session_id as string;
  return { ...fixture, events: [
    ...events.slice(0, prompt + 1),
    // Claude goes on once the application has seen the prompt and changed the permission mode (the SDK's setPermissionMode).
    { kind: 'client', action: 'setPermissionMode' },
    system(session, 'commands_changed', { commands: [] }),
    ...Array.from({ length: 30 }, (_, index) => system(session, 'informational', { content: `Claude notice ${index}` })),
    system(session, 'task_started', { task_id: 'task_read', run_id: 'run-read', task_type: 'local_agent', description: 'Read check', subagent_type: 'general-purpose' }),
    { kind: 'can_use_tool_abort', index: events[prompt]!.index },
    events.find((event) => event.message?.type === 'result')!,
    { kind: 'end' },
  ] } as unknown as ClaudeCodeSdkFixture;
}
