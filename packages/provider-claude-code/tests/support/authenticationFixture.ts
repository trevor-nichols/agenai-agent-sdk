// ------------------------------------------------------------------------------------------------
//                authenticationFixture.ts - Claude Code authentication over the scripted Claude CLI
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import {
  createClaudeCodeAuthentication,
  type ClaudeCodeAuthenticationInput,
  type ClaudeCodeAuthenticationOwner,
} from '../../src/node/authentication/index.js';
import {
  readScriptedClaudeDescendants,
  readScriptedClaudeLog,
  updateScriptedClaude,
  writeScriptedClaude,
  type ScriptedClaudeState,
} from '../../src/testing/scriptedClaude.js';

export const NODE_PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
export const FAKE_CREDENTIAL = 'sk-ant-api03-FAKE-TEST-0000';

export interface AuthenticationFixtureOptions {
  readonly state?: ScriptedClaudeState;
  /** Directory name of a CLAUDE_CONFIG_DIR under the fixture root; omitted means `$HOME/.claude`. */
  readonly configDir?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: Partial<ClaudeCodeAuthenticationInput>;
}

function processIsRunning(pid: number): boolean {
  try {
    const status = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return status !== '' && !status.startsWith('Z');
  } catch {
    return false;
  }
}

export async function createAuthenticationFixture(t: TestContext, options: AuthenticationFixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'claude-auth-'));
  const owners: ClaudeCodeAuthenticationOwner[] = [];
  t.after(async () => {
    await Promise.allSettled(owners.map((owner) => owner.dispose()));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const userHome = join(root, 'home');
  const configDir = options.configDir === undefined ? undefined : join(root, options.configDir);
  const configHome = configDir ?? join(userHome, '.claude');
  const claude = await writeScriptedClaude(join(root, 'bin'), { home: configHome, ...options.state });
  const env: Record<string, string> = {
    HOME: userHome, CLAUDE_CONFIG_DIR: join(userHome, '.claude'), PATH: NODE_PATH, ...options.env,
    ...(configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: configDir }),
  };
  const harnessLogs = [join(configHome, 'debug')];
  const diagnostics: ProviderDiagnostic[] = [];
  let changes = 0;

  // Each owner composed as the instance composes it: its dispose aborts the instance's signal, then waits for the owner's work.
  const create = (overrides: Partial<ClaudeCodeAuthenticationInput> = {}) => {
    const instance = new AbortController();
    const created = createClaudeCodeAuthentication({
      instance: instance.signal, commandPath: () => claude.path, env, cwd: root, harnessLogs,
      ...(configDir === undefined ? {} : { configDir }),
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      onChanged: () => { changes += 1; },
      loginMethods: async () => ['--claudeai', '--console', '--sso'],
      statusTimeoutMs: 5_000, loginPollMs: 50, loginTimeoutMs: 15_000,
      ...options.input, ...overrides,
    });
    const owner = Object.freeze({ ...created, dispose: () => { instance.abort(); return created.dispose(); } });
    owners.push(owner);
    return owner;
  };
  const owner = create();

  return {
    owner, create, claude, root, userHome, configHome, configDir, env, harnessLogs, diagnostics,
    authentication: owner.authentication,
    authenticationState: owner.authenticationState,
    readStatus: owner.readStatus,
    changes: () => changes,
    update: (change: ScriptedClaudeState) => updateScriptedClaude(claude.state, change),
    invocations: async (command?: string) => (await readScriptedClaudeLog(claude.log))
      .filter((entry) => command === undefined || entry.argv.slice(0, 2).join(' ') === command),
    /** Runs a command as the user's own terminal would: their HOME and PATH, nothing the provider set. */
    runInUserTerminal: (command: string, args: readonly string[]) => new Promise<void>((resolve, reject) => {
      execFile(command, [...args], { env: { HOME: userHome, CLAUDE_CONFIG_DIR: join(userHome, '.claude'), PATH: NODE_PATH } }, (error) => {
        if (error === null) resolve();
        else reject(error);
      });
    }),
    async descendants() {
      const pids = await readScriptedClaudeDescendants(claude.descendants);
      return { started: pids.length, running: pids.filter(processIsRunning) };
    },
    async waitForDescendant() {
      const deadline = Date.now() + 5_000;
      while ((await readScriptedClaudeDescendants(claude.descendants)).length === 0) {
        assert.ok(Date.now() < deadline, 'a hanging Claude command should have started its grandchild');
        await delay(10);
      }
    },
  };
}

export type AuthenticationFixture = Awaited<ReturnType<typeof createAuthenticationFixture>>;

export async function readOutput(iterator: AsyncIterator<AgentProviderOutput>): Promise<AgentProviderOutput> {
  const next = await iterator.next();
  assert.equal(next.done, false);
  return next.value as AgentProviderOutput;
}

export async function readProgress(iterator: AsyncIterator<AgentProviderOutput>) {
  const output = await readOutput(iterator);
  assert.equal(output.kind, 'authentication');
  return output.progress;
}

export async function assertEnded(iterator: AsyncIterator<AgentProviderOutput>): Promise<void> {
  assert.equal((await iterator.next()).done, true);
}

/** Resolves to 'pending' when the promise has not settled within the window. */
export function settledWithin<Value>(promise: Promise<Value>, milliseconds: number): Promise<Value | 'pending'> {
  return Promise.race([promise, delay(milliseconds, 'pending' as const)]);
}

export function startLogin(fixture: Pick<AuthenticationFixture, 'authentication'>, attemptId: string, extra: Readonly<{
  signal?: AbortSignal;
  deadlineAt?: string;
  methodId?: string;
}> = {}) {
  return fixture.authentication.start({ attemptId, flow: 'terminal', ...extra })[Symbol.asyncIterator]();
}
