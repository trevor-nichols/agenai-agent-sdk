// ------------------------------------------------------------------------------------------------
//                planModeOracle.test.ts - The installed Claude Code decides where a plan turn's mode goes back (checklist 7)
// ------------------------------------------------------------------------------------------------
// The installed Claude Code (the SDK's bundled build, a throwaway home, a fake key, its API pointed at a local
// listener that answers every request with a non-retryable 400, so each turn ends at once) is the oracle for the
// restore rule in teardown.ts. The `system/init` Claude emits as each turn starts names the mode it applies. Claude
// applies its settings' `defaultMode` only as a session starts, under its own trust rules (a repository's `auto` or
// `bypassPermissions` is dropped though `get_settings` reports it), and a running session never follows a later
// change, so a plan turn goes back to the mode it found. Settings sources are left to the SDK, as the provider does.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';

import { installedClaudeCode } from './support/claudeBinary.js';
import { sessionConfiguration } from './support/harness.js';
import { claudeCodeConfinable, confinedExecutable } from './support/confinement.js';
import { CLAUDE_CODE_LOOPBACK_ENV } from './support/netGuard.js';
import { cleanUp, closeListener, removeAfterClose, spawnOwned, type OwnedLaunch } from './support/ownedLaunch.js';
import { drain } from './support/realPeer.js';

type Message = { readonly type?: string; readonly subtype?: string; readonly permissionMode?: string };
type Query = AsyncGenerator<Message> & {
  initializationResult(): Promise<unknown>; getSettings(): Promise<unknown>; setPermissionMode(mode: string): Promise<void>; close(): void;
};
type Warm = { query(prompt: AsyncIterable<unknown>): Query; close(): void };
type Sdk = { query(input: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }): Query; startup?(input: { options: unknown }): Promise<Warm> };

const require = createRequire(import.meta.url);
const sdk = (() => { try { return require('@anthropic-ai/claude-agent-sdk') as Sdk; } catch { return undefined; } })();
const installed = installedClaudeCode();
const confinable = installed !== undefined && claudeCodeConfinable();
const FAKE_KEY = 'sk-ant-api03-FAKE-plan-oracle-key-0000';
const TURN_MS = 60_000;
const REVISIT = 'Claude Code no longer behaves as the provider\'s plan-mode restore assumes: revisit the mode controller (src/node/session/modes.ts) and teardown.ts (checklist 7)';

type Scope = 'user' | 'project' | 'local';

/**
 * A throwaway home and project, with `scope`'s settings file naming `defaultMode` when given, and the local 400 listener. Each of `ends`
 * stops what was started in the place, each of `stops` is a stop of the provider's, and `launches` are the launches started in it. Since
 * Claude Code writes into its home until it exits, the tree is removed only once every launch's output has closed and every provider
 * stop has confirmed its end, and not at all when a stop failed, left cleanup owed, or reported (`unconfirmed`) that Claude Code's
 * processes may not have ended.
 */
async function place(t: { after: (fn: () => Promise<void>) => void }, defaultMode?: string, scope: Scope = 'project') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-plan-oracle-')));
  const api = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.statusCode = 400;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'offline oracle' } }));
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const ends: (() => unknown)[] = [];
  const stops: (() => unknown)[] = [];
  const launches: OwnedLaunch[] = [];
  const unconfirmed: string[] = [];
  const settle = (end: () => unknown, receipt: boolean) => async () => {
    let outcome: unknown;
    try {
      outcome = await end();
    } catch (error) {
      unconfirmed.push('a stop failed');
      throw error;
    }
    if (!receipt) return;
    // The raw driver's dispose and close return its cleanup receipt, though typed void (src/node/session/core.ts): only `completed`
    // confirms that every Claude Code it stopped has ended; `owed` means its stop goes on. The record is fixed text, made whatever the
    // comparison does, since describing an unexpected value can throw.
    let confirmed = false;
    try {
      confirmed = isDeepStrictEqual(outcome, { cleanup: 'completed' });
    } finally {
      if (!confirmed) unconfirmed.push('a provider stop did not return { cleanup: \'completed\' }');
    }
  };
  t.after(() => cleanUp(...ends.map((end) => settle(end, false)), ...stops.map((stop) => settle(stop, true)),
    ...launches.map((launch) => () => launch.ended()), () => closeListener(api), () => {
      if (unconfirmed.length > 0) throw new Error(`This teardown does not remove ${root}: a stop did not confirm Claude Code ended (${unconfirmed.join('; ')})`);
      return removeAfterClose(launches, root);
    }));
  const [home, project] = [join(root, 'home'), join(root, 'project')];
  const files = { user: join(home, '.claude', 'settings.json'), project: join(project, '.claude', 'settings.json'),
    local: join(project, '.claude', 'settings.local.json') };
  const put = async (path: string, value: unknown) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value)); };
  await put(join(home, '.claude', '.claude.json'), { hasCompletedOnboarding: true });
  await mkdir(project, { recursive: true });
  if (defaultMode) await put(files[scope], { permissions: { defaultMode } });
  const { port } = api.address() as AddressInfo;
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ...CLAUDE_CODE_LOOPBACK_ENV };
  // The installed Claude Code, launched loopback-only (support/confinement.ts), reaching this place's listener.
  const executable = confinedExecutable(installed!, [port]);
  return { project, env, executable, ends, stops, launches, unconfirmed, write: (scope: keyof typeof files, mode: string) => put(files[scope], { permissions: { defaultMode: mode } }) };
}

/** Resolves once `ready` holds; a distinct failure when Claude is merely slow, so a timeout is never read as the oracle's answer. */
async function until(ready: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (const started = Date.now(); !(await ready()); await delay(50)) {
    if (Date.now() - started > TURN_MS) assert.fail(`Timed out after ${TURN_MS} ms waiting for ${what} (a slow runner, not an oracle failure)`);
  }
}

/** The modes Claude's `system/init` frames named, in order, as `messages` pass. */
function observed(messages: AsyncIterator<Message>, inits: string[], results: { count: number }) {
  return async () => {
    try {
      for (let next = await messages.next(); !next.done; next = await messages.next()) {
        if (next.value.type === 'system' && next.value.subtype === 'init') inits.push(next.value.permissionMode ?? '(none)');
        if (next.value.type === 'result') results.count += 1;
      }
    } catch {
      // Closed.
    }
  };
}

/** One Claude Code session over the SDK, a prompt per turn, started by the confined launcher as the SDK starts an executable. */
function claude(where: Awaited<ReturnType<typeof place>>) {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  async function* prompts() {
    for (;;) {
      while (queue.length > 0) yield queue.shift();
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  }
  const spawnClaudeCodeProcess = (spawned: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
    const launch = spawnOwned(spawned.command, spawned.args, { cwd: spawned.cwd, env: spawned.env, signal: spawned.signal, stdio: ['pipe', 'pipe', 'ignore'] });
    launch.child.on('error', () => undefined);
    where.launches.push(launch);
    return launch.child;
  };
  const query = sdk!.query({ prompt: prompts(), options: { cwd: where.project, env: { ...where.env, ANTHROPIC_API_KEY: FAKE_KEY },
    pathToClaudeCodeExecutable: where.executable, spawnClaudeCodeProcess } });
  where.ends.push(() => query.close());
  const inits: string[] = [];
  const results = { count: 0 };
  void observed(query, inits, results)();
  return {
    query,
    /** One turn; resolves with the mode its init named. */
    async turn(): Promise<string> {
      const before = results.count;
      queue.push({ type: 'user', message: { role: 'user', content: 'Go.' }, parent_tool_use_id: null, session_id: '' });
      wake?.();
      await until(() => results.count > before, `Claude Code's result for turn ${before + 1}`);
      return inits.at(-1)!;
    },
    async reportedDefault(): Promise<unknown> {
      return ((await query.getSettings()) as { effective?: { permissions?: { defaultMode?: unknown } } }).effective?.permissions?.defaultMode;
    },
  };
}

const skip = () => (!sdk || !installed ? 'The Claude Agent SDK, or its Claude Code for this platform, is not installed.'
  : !confinable ? 'No sandbox can confine Claude Code to loopback here.' : undefined);

test('Claude drops a repository\'s auto and bypassPermissions default at startup and applies its acceptEdits, though get_settings reports each', { timeout: 300_000 }, async (t) => {
  if (skip()) return t.skip(skip());
  const cases = [['project', 'auto', 'default'], ['local', 'auto', 'default'], ['project', 'bypassPermissions', 'default'],
    ['local', 'bypassPermissions', 'default'], ['project', 'acceptEdits', 'acceptEdits']] as const;
  for (const [scope, named, applied] of cases) {
    const session = claude(await place(t, named, scope));
    await session.query.initializationResult();
    assert.equal(await session.turn(), applied, `a ${scope} defaultMode ${named}: ${REVISIT}`);
    assert.equal(await session.reportedDefault(), named, `get_settings reports the merged ${named}, not the mode Claude applies`);
  }
  // The control: a user file's auto is applied offline, so the drops above are Claude's trust rule, not an unavailable auto mode.
  const user = claude(await place(t, 'auto', 'user'));
  await user.query.initializationResult();
  assert.equal(await user.turn(), 'auto', 'Claude did not apply a user file\'s auto, so this file cannot tell its trust rule from an unavailable auto mode');
});

test('a running Claude session never follows a user, project or local settings file\'s defaultMode change, before plan mode or in it', { timeout: 300_000 }, async (t) => {
  if (skip()) return t.skip(skip());
  for (const scope of ['user', 'project', 'local'] as const) {
    // No file names a default at startup, so the changed file is the one the merged settings report.
    const where = await place(t);
    const session = claude(where);
    await session.query.initializationResult();
    assert.equal(await session.turn(), 'default');
    await where.write(scope, 'acceptEdits');
    await until(async () => (await session.reportedDefault()) === 'acceptEdits', `Claude Code's get_settings to report the changed ${scope} file`);
    assert.equal(await session.turn(), 'default', `a ${scope} settings change between turns: ${REVISIT}`);
    await session.query.setPermissionMode('plan');
    await where.write(scope, 'dontAsk');
    await until(async () => (await session.reportedDefault()) === 'dontAsk', `Claude Code's get_settings to report the changed ${scope} file`);
    assert.equal(await session.turn(), 'plan', `a ${scope} settings change in plan mode: ${REVISIT}`);
    await session.query.setPermissionMode('default');
    assert.equal(await session.turn(), 'default', `the value found, written back: ${REVISIT}`);
  }
});

test('Claude refuses bypassPermissions from setPermissionMode in a session not launched with bypass available', { timeout: 120_000 }, async (t) => {
  if (skip()) return t.skip(skip());
  const session = claude(await place(t, 'bypassPermissions'));
  await session.query.initializationResult();
  // The SDK marks Claude's own error answer, which the provider alone takes as a refusal (a lost stream or a timeout is no answer).
  await assert.rejects(session.query.setPermissionMode('bypassPermissions'),
    (error: unknown) => (error as { errorClass?: unknown }).errorClass === 'control_request_failed', `Claude accepted bypassPermissions: ${REVISIT}`);
  assert.equal(await session.turn(), 'default');
});

test('the provider\'s plan turn in a repository whose settings name auto leaves Claude\'s next turn in default, never auto', { timeout: 300_000 }, async (t) => {
  if (skip()) return t.skip(skip());
  const where = await place(t, 'auto');
  const inits: string[] = [];
  // The real SDK's query, every frame the provider reads also seen here; every other member is the query's own, on its own receiver.
  const watch = (query: Query): Query => new Proxy(query, { get(target, key, receiver) {
    if (key === Symbol.asyncIterator) return () => receiver as Query;
    if (key === 'next') {
      return async () => {
        const next = await target.next();
        if (!next.done && next.value.type === 'system' && next.value.subtype === 'init') inits.push(next.value.permissionMode ?? '(none)');
        return next;
      };
    }
    const value = Reflect.get(target, key, target) as unknown;
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
  } });
  const wrapped = { query: (input: Parameters<Sdk['query']>[0]) => watch(sdk!.query(input)), ...(sdk!.startup ? {
    startup: async (input: { options: unknown }) => {
      const warm = await sdk!.startup!(input);
      return { query: (prompt: AsyncIterable<unknown>) => watch(warm.query(prompt)), close: () => warm.close() };
    },
  } : {}) };
  const driver = createClaudeCodeProviderDriver({ sdk: async () => wrapped as never, pathToClaudeCodeExecutable: where.executable,
    credentials: { apiKey: FAKE_KEY }, env: where.env, onDiagnostic: (diagnostic) => {
      if (diagnostic.reasonCode === 'claude_code_process_group_termination_unconfirmed') where.unconfirmed.push(diagnostic.reasonCode);
    } });
  const instance = await driver.materialize({ providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-plan-oracle'), driverConfiguration: {} });
  where.stops.push(() => instance.dispose());
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-plan-oracle'), workingDirectory: where.project,
    configuration: sessionConfiguration, onBindingCreated: () => undefined } as never);
  where.stops.push(() => session.close({ reason: 'shutdown' } as never));
  const turn = (id: string, interactionMode: 'plan' | 'default') => drain(session.startTurn({ turnId: parseAgentTurnId(id), interactionMode,
    parts: [{ type: 'text', text: 'Go.' }] } as never).outputs[Symbol.asyncIterator]());
  const planned = await turn('turn-plan', 'plan');
  assert.equal(planned.at(-1)?.type, 'turn.completed');
  assert.equal(planned.some((event) => event.type === 'runtime.warning' && (event.payload as { code: string }).code === 'claude_code_mode_not_restored'), false);
  await turn('turn-next', 'default');
  assert.deepEqual(inits, ['plan', 'default'], 'the plan turn, then Claude\'s next turn: the provider left Claude in another mode than '
    + `the one the plan turn found (if Claude's own cases in this file pass, the provider regressed; otherwise: ${REVISIT})`);
});
