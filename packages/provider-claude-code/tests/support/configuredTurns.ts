// ------------------------------------------------------------------------------------------------
//                configuredTurns.ts - Turns over the configuration Claude Code reports it loaded
// ------------------------------------------------------------------------------------------------
// A turn echoing a value beside Claude's report of its settings and MCP servers, the configuration files it reads, and what a
// turn published (tests/configuredCredentials*.test.ts).

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestInstance, openTestSession, runTestTurn } from './harness.js';

export const PLACEHOLDER = '[REDACTED]';
export const UNSETTLED = 'claude_code_credentials_unsettled';
export const UNTRACED = 'claude_code_configuration_untraced';

/** A turn whose text is `value`, and Claude's report of its configuration. */
export function reporting(value: string, settingsEnv: Record<string, string>, servers: readonly unknown[]): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture('structured-output');
  let first = true;
  const events = fixture.events.flatMap((event) => {
    const message = event.message as { type?: string; event?: { delta?: { type?: string; text?: string } } } | undefined;
    if (message?.type !== 'stream_event' || message.event?.delta?.type !== 'text_delta') return [event];
    if (!first) return [];
    first = false;
    return [{ ...event, message: { ...message, event: { ...message.event, delta: { ...message.event.delta, text: `upstream said ${value} here` } } } }];
  });
  return { ...fixture, events: [...events,
    { kind: 'client_result', action: 'getSettings', result: { effective: { env: settingsEnv }, sources: [{ source: 'userSettings', settings: { env: settingsEnv } }] } },
    { kind: 'client_result', action: 'mcpServerStatus', result: servers }] } as ClaudeCodeSdkFixture;
}

export async function files(entries: Record<string, unknown>): Promise<() => Promise<string[]>> {
  for (const [path, value] of Object.entries(entries)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value));
  }
  return () => Promise.all(Object.keys(entries).map((path) => readFile(path, 'utf8')));
}

export async function turnIn(instance: Awaited<ReturnType<typeof openTestInstance>>['instance'], directory: string) {
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await session.close({ reason: 'shutdown' });
  return turn;
}

export async function publishedTurn(instance: Awaited<ReturnType<typeof openTestInstance>>['instance'], directory: string): Promise<string> {
  const turn = await turnIn(instance, directory);
  return JSON.stringify([turn.outputs, turn.requests]);
}
