// ------------------------------------------------------------------------------------------------
//                authHomes.ts - Codex instances that share or split Codex homes in one registry - Dependencies: public driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { parseAgentInstanceId, parseAgentProviderKey } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createCodexProviderDriver, type CodexProviderOptions } from '../../src/node/index.js';
import type { CodexAppServerPurpose } from '../../src/node/processTransport.js';
import type { CodexAppServerInboundMessage } from '../../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';
import { AUTH_NOW_MS, readLogin, type CodexSupportedAuthentication, type ScriptedCodexLogin } from './authLogin.js';
import { CODEX_ACCOUNT_READ_INVALID, codexUnknownMethod, createCodexAccountQuotaNativeServer } from './accountQuotaNativeServer.js';
import { CODEX_TEST_BINARY } from './codexHarness.js';
import { createCodexEnvironmentServer } from './environmentFixture.js';

/**
 * What `account/read` reports when it answers: a ChatGPT login, none, a configuration that needs no OpenAI login, a
 * result with no account fields, Codex's answer to a method it does not know, or another Codex refusal.
 */
export type CodexHomeAccount = 'chatgpt' | 'none' | 'not_required' | 'unknown' | 'unsupported' | 'refused';

export interface CodexHomesSpawn {
  readonly purpose: CodexAppServerPurpose;
  readonly home: string | undefined;
}

export interface CodexHomesInput {
  /** Each home's account; the test changes it as Codex would. */
  readonly accounts: Record<string, CodexHomeAccount>;
  /** Each instance's Codex home (`homePath`). */
  readonly instances: Readonly<Record<string, string>>;
  /** Each home's login and sign-out processes, in order. */
  readonly logins?: Readonly<Record<string, readonly ScriptedCodexLogin[]>>;
  /** Project directories, by name under the working directory, whose Codex configuration decides `account/read` there. */
  readonly projects?: Readonly<Record<string, CodexHomeAccount>>;
  /** Holds a probe's answer to `method`, already decided, until the returned promise settles. */
  readonly holdProbeAnswer?: (home: string | undefined, method: string) => Promise<void> | undefined;
  readonly options?: Omit<CodexProviderOptions, 'spawn' | 'now'>;
}

const ACCOUNT_READS = Object.freeze({
  chatgpt: { account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true },
  none: { account: null, requiresOpenaiAuth: true },
  not_required: { account: null, requiresOpenaiAuth: false },
  unknown: {},
});

function accountAnswer(account: CodexHomeAccount) {
  if (account === 'unsupported') return { error: codexUnknownMethod('account/read') };
  if (account === 'refused') return { error: CODEX_ACCOUNT_READ_INVALID };
  return { result: ACCOUNT_READS[account] };
}

function respondingCodex(account: () => CodexHomeAccount, hold: (method: string) => Promise<void> | undefined): ScriptedCodexProcess {
  const respond = createCodexScriptResponder({});
  return createScriptedCodexProcess([], (message, process) => {
    const request = 'id' in message && 'method' in message ? message : undefined;
    const answers = request?.method === 'account/read'
      ? [{ id: request.id, ...accountAnswer(account()) } as CodexAppServerInboundMessage]
      : respond(message);
    const held = request === undefined ? undefined : hold(request.method);
    const push = () => { for (const answer of answers) process.push(answer); };
    if (held) void held.then(push);
    else push();
  });
}

/** One registry whose instances name their Codex homes; probes answer with their home's account when they answer. */
export async function createCodexHomes(t: TestContext, input: CodexHomesInput) {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-auth-homes-')));
  const projects = new Map<string, CodexHomeAccount>();
  for (const [name, account] of Object.entries(input.projects ?? {})) {
    await mkdir(join(workingDirectory, name));
    projects.set(join(workingDirectory, name), account);
  }
  const spawned: CodexHomesSpawn[] = [];
  const queues = new Map(Object.entries(input.logins ?? {}).map(([home, logins]) => [home, [...logins]]));
  const open = new Set<AsyncIterator<AgentProviderOutput>>();
  const driver = createCodexProviderDriver({
    ...input.options,
    now: () => new Date(AUTH_NOW_MS),
    spawn(_command, _args, options) {
      const home = options.env?.CODEX_HOME;
      spawned.push({ purpose: options.purpose, home });
      if (options.purpose === 'probe') {
        return respondingCodex(() => projects.get(String(options.cwd)) ?? input.accounts[home ?? ''] ?? 'unknown',
          (method) => input.holdProbeAnswer?.(home, method)).process;
      }
      if (options.purpose === 'session') return createCodexEnvironmentServer(String(options.cwd)).process.process;
      if (options.purpose === 'account_quota') {
        const answer = accountAnswer(input.accounts[home ?? ''] ?? 'unknown');
        return createCodexAccountQuotaNativeServer('error' in answer
          ? { refuse: { 'account/read': answer.error } }
          : { accountRead: answer.result }).process.process;
      }
      const login = options.purpose === 'login' ? queues.get(home ?? '')?.shift() : undefined;
      if (!login) throw new Error(`No scripted Codex ${options.purpose} process for ${String(home)}.`);
      return login.codex.process;
    },
  });
  const registry = await createAgentProviderRegistry({
    drivers: [driver],
    definitions: Object.entries(input.instances).map(([instanceId, homePath]) => ({
      providerKey: parseAgentProviderKey('codex'),
      instanceId: parseAgentInstanceId(instanceId),
      driverConfiguration: { binaryPath: CODEX_TEST_BINARY, catalogWorkingDirectory: workingDirectory, homePath },
    })),
  });
  t.after(async () => {
    for (const iterator of open) void iterator.return?.()?.catch(() => undefined);
    try {
      await registry.dispose();
    } finally {
      await rm(workingDirectory, { recursive: true, force: true });
    }
  });
  const instance = (instanceId: string) => registry.requireInstance(parseAgentInstanceId(instanceId));
  return Object.freeze({
    workingDirectory,
    project: (name: string) => join(workingDirectory, name),
    spawned,
    instance,
    authentication(instanceId: string): CodexSupportedAuthentication {
      const authentication = instance(instanceId).adapter.authentication;
      assert.equal(authentication.kind, 'supported');
      return authentication as CodexSupportedAuthentication;
    },
    read: (outputs: AsyncIterable<AgentProviderOutput>) => readLogin(outputs, open),
    count: (purpose: CodexAppServerPurpose, home: string) =>
      spawned.filter((spawn) => spawn.purpose === purpose && spawn.home === home).length,
  });
}
