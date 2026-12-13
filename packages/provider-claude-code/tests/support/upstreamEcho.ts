// ------------------------------------------------------------------------------------------------
//                upstreamEcho.ts - A turn whose streamed text echoes a value between fixed words
// ------------------------------------------------------------------------------------------------

import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

/** The structured-output recording with Claude's streamed text replaced by one delta, `upstream said <value> here`. */
export function upstreamEchoing(value: string): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture('structured-output');
  let first = true;
  const events = fixture.events.flatMap((event) => {
    const message = event.message as { type?: string; event?: { delta?: { type?: string; text?: string } } } | undefined;
    if (message?.type !== 'stream_event' || message.event?.delta?.type !== 'text_delta') return [event];
    if (!first) return [];
    first = false;
    return [{ ...event, message: { ...message, event: { ...message.event, delta: { ...message.event.delta, text: `upstream said ${value} here` } } } }];
  });
  return { ...fixture, events };
}
