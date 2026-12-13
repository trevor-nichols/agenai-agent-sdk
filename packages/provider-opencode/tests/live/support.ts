// ------------------------------------------------------------------------------------------------
//                support.ts - Live OpenCode smoke helpers: instances, servers, turns - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderSession, type AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

import { OPENCODE_PROVIDER_DESCRIPTION, OPENCODE_PROVIDER_KEY } from '../../src/index.js';
import { collectOpenCodeTurn, openCodeSelectedConfiguration, type OpenCodeAnswer } from '../support/harness.js';
import { openCodeTestDriver } from '../support/openCodeDriver.js';
import { assertOpenCodeGuarded } from '../support/openCodeGuard.js';

export function readOpenCodeSmokeSettings(input?: Parameters<typeof readLiveSmokeSettings>[1]) {
  return readLiveSmokeSettings(OPENCODE_PROVIDER_KEY, input);
}

export const settings = readOpenCodeSmokeSettings({
  apiKeyVariables: OPENCODE_PROVIDER_DESCRIPTION.authentication.apiKey.filter((entry) => /^[A-Z][A-Z0-9_]*$/u.test(entry)),
});
export const enabled = settings.enabled ? settings : undefined;

export function skipLiveRoute(route: 'api-key' | 'harness-login'): string | false {
  if (!settings.enabled) return settings.reason;
  return settings.credentials === 'both' || settings.credentials === route ? false : `${route} route not selected.`;
}

/** The key reaches OpenCode only through an environment; tests never print it. */
export function apiKey(): string | undefined {
  return process.env.OPENAI_API_KEY?.trim() || undefined;
}

export function baseEnvironment(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir() };
}

/** A throwaway home and workspace; OpenCode's own state lives in the home. `ownWorkspace` ignores the shared workspace override. */
export function scratch(label: string, input: Readonly<{ ownWorkspace?: boolean }> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `agen-ai-opencode-live-${label}-`)));
  const home = join(root, 'home');
  const workspace = (input.ownWorkspace ? undefined : enabled?.workspace) ?? join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace, { recursive: true });
  return { root, home, workspace, remove: () => { if (!enabled?.keepWorkspace) rmSync(root, { recursive: true, force: true }); } };
}

export async function openInstance(driverConfiguration: Readonly<Record<string, unknown>>, fetch?: typeof globalThis.fetch) {
  assertOpenCodeGuarded('A live OpenCode test');
  const instanceId = parseAgentInstanceId(`opencode-live-${randomBytes(3).toString('hex')}`);
  // An attached server is the application's own process: `binaryPath` configures a spawned one only.
  const spawned = (driverConfiguration.server as { kind?: unknown } | undefined)?.kind !== 'attach';
  const registry = await createAgentProviderRegistry({
    drivers: [openCodeTestDriver({ limits: { serverStartTimeoutMs: 60_000 }, ...(fetch ? { fetch } : {}) })],
    definitions: [{ providerKey: OPENCODE_PROVIDER_KEY, instanceId, driverConfiguration: {
      ...(spawned && enabled?.binaryPath ? { binaryPath: enabled.binaryPath } : {}), ...driverConfiguration } }],
  });
  const instance = registry.requireInstance(instanceId);
  const sessions: AgentProviderSession[] = [];
  return {
    instance,
    /** `model` null leaves the choice to OpenCode's own configuration. */
    async createSession(workingDirectory: string, model: string | null | undefined = enabled?.model) {
      const selections = model ? [{ key: 'model', optionId: model }] : [];
      const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId(`live-${sessions.length + 1}`),
        workingDirectory, configuration: openCodeSelectedConfiguration(selections), onBindingCreated: () => undefined });
      sessions.push(session);
      return session;
    },
    /** Every session closes, then the registry, whatever each step returns; then each failure or owed work is thrown together. */
    async dispose(): Promise<void> {
      const failures: unknown[] = [];
      for (const session of sessions) {
        const outcome = await Promise.resolve().then(() => session.close({ reason: 'shutdown' })).catch((error: unknown) => ({ error }));
        if (outcome !== undefined) failures.push(outcome);
      }
      const receipt = await Promise.resolve().then(() => registry.dispose()).catch((error: unknown) => ({ error }));
      if (receipt !== undefined) failures.push(receipt);
      if (failures.length > 0) throw new AggregateError(failures, 'OpenCode cleanup did not complete.');
    },
  };
}

/**
 * Runs the test's body, then each cleanup step whatever the ones before it did. Every failure is reported together, the
 * body's first, so a failed step neither skips the steps after it nor hides why the test failed.
 */
export async function withCleanup<T>(body: () => Promise<T>, ...steps: readonly (() => unknown)[]): Promise<T> {
  const outcome = await Promise.resolve().then(body).then((value) => ({ value }), (error: unknown) => ({ error }));
  const failures: unknown[] = 'error' in outcome ? [outcome.error] : [];
  for (const step of steps) await Promise.resolve().then(step).catch((error: unknown) => { failures.push(error); });
  if ('value' in outcome && failures.length === 0) return outcome.value;
  throw failures.length === 1 ? failures[0] : new AggregateError(failures, 'The test or its cleanup failed.');
}

/** One real turn, interrupted at the smoke timeout; approvals are answered once. */
export async function liveTurn(session: AgentProviderSession, text: string, parts?: AgentProviderStartTurnInput['parts']) {
  const answer: OpenCodeAnswer = (request) => request.requestKind === 'approval'
    ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'once' as never } : 'skip';
  const turnId = parseAgentTurnId(`turn-${randomBytes(3).toString('hex')}`);
  const timer = setTimeout(() => {
    if (session.interruption.kind === 'supported') void session.interruption.interruptTurn({ turnId, reason: 'timeout' });
  }, enabled?.timeoutMs ?? 300_000);
  try {
    return await collectOpenCodeTurn(session, { turnId, interactionMode: 'default', summary: text, parts: parts ?? [{ type: 'text', text }] }, answer);
  } finally {
    clearTimeout(timer);
  }
}

/** What every live case checks: a completed turn, mapped items, a usage observation, and no key anywhere. */
export function assertLiveTurn(result: Awaited<ReturnType<typeof liveTurn>>): readonly string[] {
  const { events, outputs } = result;
  const end = events.at(-1);
  assert.equal(end?.type === 'turn.completed' ? end.payload.outcome : end?.type, 'completed',
    end?.type === 'turn.completed' ? `the turn ended ${end.payload.outcome} (${end.payload.error?.code ?? 'no code'}`
      + `${end.payload.reason ? `, OpenCode's error type ${end.payload.reason}` : ''})` : undefined);
  assert.ok(events.some((event) => event.type === 'usage.observed'), 'OpenCode reported usage');
  const key = apiKey();
  if (key) assert.ok(!JSON.stringify(outputs).includes(key), 'the key appears in no output');
  return [...new Set(events.flatMap((event: AgentEvent) => event.type === 'item.completed' ? [event.payload.itemKind] : []))];
}

/** The application's own `opencode serve`, for attach mode. */
export async function startOwnServer(input: { cwd: string; env: Record<string, string> }) {
  assertOpenCodeGuarded('A live OpenCode test');
  const password = randomBytes(18).toString('base64url');
  const child = spawn(enabled?.binaryPath ?? 'opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'],
    { cwd: input.cwd, env: { ...input.env, OPENCODE_PASSWORD: password }, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  // Its one completion from spawn on, so a stop after it already exited, or failed to start, does not wait for an event already past.
  const failed = new Promise<Error>((resolve) => { child.once('error', resolve); });
  const completed = Promise.race([new Promise<void>((resolve) => { child.once('exit', () => resolve()); }), failed.then(() => undefined)]);
  /** The detached server's process group stopped, joined once it has gone. */
  const stop = async () => {
    try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* already gone, or never started */ }
    await completed;
  };
  let output = '';
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('opencode serve did not report its address')), 60_000);
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(output);
      if (match) { clearTimeout(timer); resolve(match[1]!); }
    });
    void failed.then((error) => { clearTimeout(timer); reject(error); });
    void completed.then(() => { clearTimeout(timer); reject(new Error('opencode serve exited before listening')); });
  }).catch(async (error: unknown) => {
    await stop();
    throw error;
  });
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  return {
    url, password,
    info: async () => (await fetch(`${url}/api/info`, { headers: { authorization } })).status,
    /** OpenCode's own answer to a GET, read beside the provider for what the native server holds. */
    async read(path: string, directory: string): Promise<unknown> {
      const located = `${path}${path.includes('?') ? '&' : '?'}location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
      const response = await fetch(`${url}${located}`, { headers: { authorization } });
      if (!response.ok) throw new Error(`OpenCode answered ${response.status} to GET ${path}`);
      return response.json();
    },
    stop,
  };
}
