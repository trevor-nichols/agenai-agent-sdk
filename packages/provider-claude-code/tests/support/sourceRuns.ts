// ------------------------------------------------------------------------------------------------
//                sourceRuns.ts - A turn through the public driver over configuration written to a throwaway home
// ------------------------------------------------------------------------------------------------

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestInstance, openTestSession, runTestTurn, type temporaryDirectory } from './harness.js';

export const PLACEHOLDER = '[REDACTED]';
export const UNTRACED = 'claude_code_configuration_untraced';

/** A turn whose text is `text`, and Claude's report: its effective settings and the MCP servers it loaded. */
export function reporting(text: string, servers: readonly unknown[] = []): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture('structured-output');
  let first = true;
  const events = fixture.events.flatMap((event) => {
    const message = event.message as { type?: string; event?: { delta?: { type?: string; text?: string } } } | undefined;
    if (message?.type !== 'stream_event' || message.event?.delta?.type !== 'text_delta') return [event];
    if (!first) return [];
    first = false;
    return [{ ...event, message: { ...message, event: { ...message.event, delta: { ...message.event.delta, text } } } }];
  });
  return { ...fixture, events: [...events, { kind: 'client_result', action: 'getSettings', result: { effective: {}, sources: [] } },
    { kind: 'client_result', action: 'mcpServerStatus', result: servers }] } as ClaudeCodeSdkFixture;
}

/** Writes each file: a string as written, anything else as JSON, a buffer as its bytes. */
export async function write(entries: Readonly<Record<string, unknown>>): Promise<void> {
  for (const [path, value] of Object.entries(entries)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  }
}

/**
 * One turn over `fixture` with `home` as Claude's home, in the working directory `within` returns (the instance's own by default):
 * what it published, its diagnostics and the readiness after it.
 */
export async function published(t: Parameters<typeof temporaryDirectory>[0], fixture: ClaudeCodeSdkFixture, home: string,
  env: Readonly<Record<string, string>>, within: (directory: string) => Promise<string> = async (directory) => directory) {
  const { instance, directory, diagnostics } = await openTestInstance(t, [fixture],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...env } });
  const { session } = await openTestSession(instance, await within(directory));
  const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await session.close({ reason: 'shutdown' });
  const readiness = await instance.checkReadiness();
  return { text: JSON.stringify(turn.outputs), events: turn.events, diagnostics, readiness, directory };
}

export type SourceRun = Awaited<ReturnType<typeof published>>;

/** Whether the run reported untraced configuration everywhere it says so: one diagnostic, the first turn's warning, readiness. */
export function untracedEverywhere(run: SourceRun): Readonly<{ diagnostics: number; warned: boolean; protection?: string }> {
  return {
    diagnostics: run.diagnostics.filter((entry) => (entry as { reasonCode?: string }).reasonCode === UNTRACED).length,
    warned: run.events.some((event) => event.type === 'runtime.warning' && (event.payload as { code?: string }).code === UNTRACED),
    protection: (run.readiness.diagnostics.data as { outputProtection?: { status?: string } }).outputProtection?.status,
  };
}
