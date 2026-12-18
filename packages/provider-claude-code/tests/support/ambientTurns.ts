// ------------------------------------------------------------------------------------------------
//                ambientTurns.ts - One scripted turn through the public driver over a throwaway home's ambient stores
// ------------------------------------------------------------------------------------------------
// A scripted Claude (the structured-output recording) whose one text delta is the given text, run in a
// throwaway home with the given environment: what the turn published, how many untraced diagnostics
// the instance emitted, whether the first turn warned, and what readiness says of output protection.
// The host paths outside that home read as absent, as in a replay (replayHost.ts), and the turn runs on
// the harness's API-key route unless it asks for another (testRoute.ts).

import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import './replayHost.js';
import { openTestInstance, openTestSession, runTestTurn, type temporaryDirectory } from './harness.js';
import { keyRunsOf } from './keyRunGate.js';

export const PLACEHOLDER = '[REDACTED]';
export const UNTRACED = 'claude_code_configuration_untraced';
export const BEDROCK = Object.freeze({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' });
export const VERTEX = Object.freeze({ CLAUDE_CODE_USE_VERTEX: 'true', ANTHROPIC_VERTEX_PROJECT_ID: 'fake-project-0001', CLOUD_ML_REGION: 'us-east5' });

/** A turn whose text is `text`, and Claude's report of its settings (the `env` it applied, and any `effective` settings beside it). */
export function echoing(text: string, settingsEnv: Record<string, string> = {}, effective: Record<string, unknown> = {},
  sources?: readonly Record<string, unknown>[]): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture('structured-output');
  let first = true;
  const events = fixture.events.flatMap((event) => {
    const message = event.message as { type?: string; event?: { delta?: { type?: string; text?: string } } } | undefined;
    if (message?.type !== 'stream_event' || message.event?.delta?.type !== 'text_delta') return [event];
    if (!first) return [];
    first = false;
    return [{ ...event, message: { ...message, event: { ...message.event, delta: { ...message.event.delta, text } } } }];
  });
  return { ...fixture, events: [...events, { kind: 'client_result', action: 'getSettings', result: { effective: { ...effective, env: settingsEnv }, ...(sources !== undefined && { sources }) } },
    { kind: 'client_result', action: 'mcpServerStatus', result: [] }] } as ClaudeCodeSdkFixture;
}

/** Each file under `root`: a string as it is, anything else as JSON. */
export async function writeFiles(root: string, entries: Record<string, unknown>): Promise<void> {
  for (const [path, value] of Object.entries(entries)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof value === 'string' || value instanceof Uint8Array ? value : JSON.stringify(value));
  }
}

/**
 * Files written into the instance's directory before the session opens (`project`), the session's working directory below it
 * (`cwd`, else the directory itself), what else is written once that directory is known (`prepare`, given the working directory's
 * real path), the scripted SDK's own input (`sdk`), and a chance to release held replies before the turn (`afterOpen`).
 */
export interface AmbientTurnSetup {
  readonly sources?: readonly Record<string, unknown>[];
  readonly project?: Record<string, unknown>;
  readonly cwd?: string;
  readonly prepare?: (cwd: string) => Promise<void>;
  readonly afterOpen?: (diagnostics: unknown[]) => Promise<void>;
  readonly sdk?: Parameters<typeof openTestInstance>[3];
}

export async function ambientTurn(t: Parameters<typeof temporaryDirectory>[0], text: string, home: string, env: Record<string, string>,
  settingsEnv: Record<string, string> = {}, options: Omit<Parameters<typeof openTestInstance>[2] & object, 'env'> = {}, effective: Record<string, unknown> = {},
  setup: AmbientTurnSetup = {}) {
  const { instance, directory, diagnostics } = await openTestInstance(t, [echoing(text, settingsEnv, effective, setup.sources)],
    { ...options, env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...env } }, setup.sdk);
  if (setup.project) await writeFiles(directory, setup.project);
  const cwd = setup.cwd ? join(directory, setup.cwd) : directory;
  await mkdir(cwd, { recursive: true });
  await setup.prepare?.(await realpath(cwd));
  const { session } = await openTestSession(instance, cwd);
  await setup.afterOpen?.(diagnostics);
  const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await session.close({ reason: 'shutdown' });
  const readiness = await instance.checkReadiness();
  const untraced = diagnostics.filter((entry) => (entry as { reasonCode?: string }).reasonCode === UNTRACED).length;
  const warned = turn.events.some((event: { type: string; payload: unknown }) => event.type === 'runtime.warning' && (event.payload as { code: string }).code === UNTRACED);
  const outputProtection = (readiness.diagnostics.data as { outputProtection?: { status?: string; reasonCode?: string; reasonCodes?: readonly string[] } }).outputProtection;
  const warnings = turn.events.flatMap((event: { type: string; payload: unknown }) => event.type === 'runtime.warning' ? [(event.payload as { code: string }).code] : []);
  return { text: JSON.stringify(turn.outputs), untraced, warned, warnings, diagnostics, readiness, outputProtection,
    protection: outputProtection?.status, reasonCode: outputProtection?.reasonCode };
}

/** The assistant's streamed text in an `ambientTurn`'s published outputs, its deltas joined. */
export function assistantText(published: string): string {
  return (JSON.parse(published) as readonly { event?: { type?: string; payload?: { streamKind?: string; delta?: string } } }[])
    .filter((output) => output.event?.type === 'content.delta' && output.event.payload?.streamKind === 'assistant_text')
    .map((output) => output.event!.payload!.delta).join('');
}

/**
 * As `ambientTurn`, a session each, turn after turn until one starts with no encrypted key still being opened in the background
 * (keyUnlocking.ts): that turn's output, and how many turns warned before it.
 */
export async function keyedTurn(t: Parameters<typeof temporaryDirectory>[0] & Parameters<typeof keyRunsOf>[0], text: string, home: string, env: Record<string, string>,
  options: Omit<Parameters<typeof openTestInstance>[2] & object, 'env'> = {},
  { attempts = 30, settingsEnv = {} }: { attempts?: number; settingsEnv?: Record<string, string> } = {}) {
  // Calls in one test share its gate, and no run has a bound: each ends with its attempts. A turn that warns waits for the
  // end of the latest run this call started.
  const runs = keyRunsOf(t);
  const first = runs.length;
  const { instance, directory } = await openTestInstance(t, Array.from({ length: attempts }, () => echoing(text, settingsEnv)),
    { ...options, env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...env } });
  for (let index = 0; index < attempts; index += 1) {
    const { session } = await openTestSession(instance, directory, `claude-keyed-session-${index + 1}`);
    const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
    await session.close({ reason: 'shutdown' });
    const pending = turn.events.some((event: { type: string; payload: unknown }) => event.type === 'runtime.warning'
      && (event.payload as { code: string }).code === 'claude_code_key_forms_pending');
    if (!pending) return { text: JSON.stringify(turn.outputs), warned: index };
    if (runs.length > first) await runs.at(-1)!.ended;
  }
  throw new Error('An encrypted key was still being opened after every turn.');
}

/** A shared-file profile's static keys. */
export const awsKeys = (id: string, secret: string, token?: string) =>
  `aws_access_key_id = ${id}\naws_secret_access_key = ${secret}\n${token ? `aws_session_token = ${token}\n` : ''}`;
