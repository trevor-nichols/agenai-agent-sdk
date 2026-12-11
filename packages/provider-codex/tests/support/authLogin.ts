// ------------------------------------------------------------------------------------------------
//                authLogin.ts - A scripted Codex login app-server and a login-attempt reader - Dependencies: codexHarness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type { AgentAuthenticationProgress, AgentProviderOutput, AgentValidatedProviderAdapter } from '@agen-ai/agent-runtime';

import type { CodexProviderOptions } from '../../src/node/index.js';
import type { CodexAppServerProcessSpawnOptions } from '../../src/node/processTransport.js';
import type { CodexAppServerInboundMessage, CodexJsonRpcId } from '../../src/node/protocol.js';
import { CODEX_RECORDED_USER_AGENT, createScriptedCodexProcess, type CodexScript, type ScriptedCodexProcess } from '../../src/testing/index.js';
import type { CodexJsonRpcErrorAnswer } from './accountQuotaNativeServer.js';
import { createCodexTestInstance, type CodexTestInstance } from './codexHarness.js';

/** `CancelLoginAccountResponse` (codex-cli 0.167.2): `notFound` when no login with that id is pending. */
const CANCEL_RESULTS = Object.freeze({ canceled: { status: 'canceled' }, notFound: { status: 'notFound' } });
/** `LogoutAccountResponse` is an empty object; `account/updated` follows it. */
const LOGOUT_RESULT = Object.freeze({});
const SIGNED_OUT_UPDATE = Object.freeze({ authMode: null, planType: null });

/** Codex's own error text carries it; no progress may. */
export const CODEX_LOGIN_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.codex-login-access-token.c2lnbmF0dXJl';
export const CODEX_AUTH_URL = 'https://auth.openai.com/oauth/authorize?client_id=codex-cli&state=codex-state-1';
export const CODEX_DEVICE_URL = 'https://auth.openai.com/codex/device';
export const CODEX_USER_CODE = 'ABCD-1234';
export const AUTH_NOW_MS = Date.parse('2026-11-19T15:00:00.000Z');
export const AUTH_NOW = new Date(AUTH_NOW_MS).toISOString();
/** A message Codex never receives fails before the login that waits on it, so the failure names it. */
const RECEIVE_WAIT_MS = 1_000;
const END_WAIT_MS = 2_000;

type HeldMethod = 'account/login/start' | 'account/login/cancel' | 'account/logout';

/**
 * How Codex answers `account/login/cancel`: it honored the cancel and then reports the login failed (or its completion
 * never arrives), it had no such login pending, it answered with an error, or the login had just completed first.
 */
export type CodexCancelAnswer = 'canceled' | 'canceled_without_completion' | 'notFound' | 'error' | 'completed';

/** A wait that never ends fails with what it waited for instead of the test's timeout. */
function within<T>(promise: Promise<T>, what: string, milliseconds: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within ${milliseconds} ms.`)), milliseconds);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export interface ScriptedCodexLogin {
  readonly codex: ScriptedCodexProcess;
  readonly loginId: string;
  /** The params of every request the provider sent for `method`, in order. */
  readonly params: (method: string) => readonly unknown[];
  /** Resolves once the provider has sent `method`. */
  readonly received: (method: string) => Promise<void>;
  /** Codex's `account/login/completed`; a failure carries Codex's own error text. */
  readonly complete: (success: boolean) => void;
  /** Answers a request held with `hold`. */
  readonly answer: (method: HeldMethod) => void;
}

/** Answers like Codex's app-server: the login it was asked for, its cancel and its sign-out, or Codex's error for `refuse`. */
export function createScriptedCodexLogin(
  input: Readonly<{
    loginId?: string;
    hold?: readonly HeldMethod[];
    cancel?: CodexCancelAnswer;
    refuse?: Readonly<Partial<Record<HeldMethod, CodexJsonRpcErrorAnswer>>>;
  }> = {},
): ScriptedCodexLogin {
  const loginId = input.loginId ?? 'codex-login-1';
  const held = new Map<HeldMethod, Readonly<{ id: CodexJsonRpcId; params: Record<string, unknown> }>>();
  const waiters: { readonly method: string; readonly resolve: () => void }[] = [];
  const message = (value: unknown) => value as CodexAppServerInboundMessage;
  const completed = (success: boolean, error: string | null) =>
    message({ method: 'account/login/completed', params: { loginId, success, error } });
  const start = (type: unknown) => {
    if (type === 'chatgpt') return { result: { type, loginId, authUrl: CODEX_AUTH_URL } };
    if (type === 'chatgptDeviceCode') return { result: { type, loginId, verificationUrl: CODEX_DEVICE_URL, userCode: CODEX_USER_CODE } };
    return { error: { code: -32_602, message: `Unsupported login type ${String(type)}.` } };
  };
  const cancel = (id: CodexJsonRpcId) => {
    switch (input.cancel ?? 'canceled') {
      case 'canceled':
        codex.push(message({ id, result: CANCEL_RESULTS.canceled }));
        codex.push(completed(false, `Login was canceled. ${CODEX_LOGIN_TOKEN}`));
        return;
      case 'canceled_without_completion':
        codex.push(message({ id, result: CANCEL_RESULTS.canceled }));
        return;
      case 'notFound':
        codex.push(message({ id, result: CANCEL_RESULTS.notFound }));
        return;
      case 'error':
        codex.push(message({ id, error: { code: -32_603, message: `Codex could not cancel the login. ${CODEX_LOGIN_TOKEN}` } }));
        return;
      case 'completed':
        codex.push(completed(true, null));
        codex.push(message({ id, result: CANCEL_RESULTS.notFound }));
    }
  };
  const settle = (method: HeldMethod, id: CodexJsonRpcId, params: Record<string, unknown>) => {
    const refusal = input.refuse?.[method];
    if (refusal) return codex.push(message({ id, error: refusal }));
    if (method === 'account/login/start') return codex.push(message({ id, ...start(params.type) }));
    if (method === 'account/login/cancel') return cancel(id);
    codex.push(message({ id, result: LOGOUT_RESULT }));
    codex.push(message({ method: 'account/updated', params: SIGNED_OUT_UPDATE }));
  };
  const codex = createScriptedCodexProcess([], (sent) => {
    if (!('method' in sent)) return;
    for (const waiter of waiters.filter((candidate) => candidate.method === sent.method)) waiter.resolve();
    if (!('id' in sent)) return;
    const params = (sent.params ?? {}) as Record<string, unknown>;
    if (sent.method === 'initialize') codex.push(message({ id: sent.id, result: { userAgent: CODEX_RECORDED_USER_AGENT } }));
    if (sent.method === 'config/read') codex.push(message({ id: sent.id, result: { config: {} } }));
    if (sent.method === 'configRequirements/read') codex.push(message({ id: sent.id, result: { requirements: null } }));
    if (sent.method === 'account/login/start' || sent.method === 'account/login/cancel' || sent.method === 'account/logout') {
      if (input.hold?.includes(sent.method)) held.set(sent.method, { id: sent.id, params });
      else settle(sent.method, sent.id, params);
    }
  });
  const sentParams = (method: string) => codex.sentMessages.flatMap((sent) =>
    'method' in sent && sent.method === method ? [sent.params ?? null] : []);
  return Object.freeze({
    codex,
    loginId,
    params: sentParams,
    received: (method: string) => sentParams(method).length > 0
      ? Promise.resolve()
      : within(new Promise<void>((resolve) => { waiters.push({ method, resolve }); }), `Codex receiving ${method}`, RECEIVE_WAIT_MS),
    complete: (success: boolean) => {
      codex.push(completed(success, success ? null : `Token exchange failed: ${CODEX_LOGIN_TOKEN}`));
    },
    answer: (method: HeldMethod) => {
      const request = held.get(method);
      assert.notEqual(request, undefined, `Codex holds no ${method}.`);
      held.delete(method);
      settle(method, request!.id, request!.params);
    },
  });
}

export type CodexSupportedAuthentication = Extract<AgentValidatedProviderAdapter['authentication'], { kind: 'supported' }>;

export interface CodexLoginTestInstance {
  readonly harness: CodexTestInstance;
  readonly authentication: CodexSupportedAuthentication;
  /** How many Codex processes of `purpose` the provider has started. */
  readonly count: (purpose: CodexAppServerProcessSpawnOptions['purpose']) => number;
  /** Reads a login attempt; one the test leaves unfinished is closed before the instance is disposed. */
  readonly read: (outputs: AsyncIterable<AgentProviderOutput>) => CodexLoginAttempt;
}

/** A logged-in instance on a fixed clock whose `login` processes are `logins`, in order. */
export async function createCodexLoginTestInstance(
  t: TestContext,
  input: Readonly<{ logins: readonly ScriptedCodexLogin[]; probe?: CodexScript; options?: Omit<CodexProviderOptions, 'spawn' | 'now'> }>,
): Promise<CodexLoginTestInstance> {
  const queue = [...input.logins];
  const open = new Set<AsyncIterator<AgentProviderOutput>>();
  const harness = await createCodexTestInstance({
    ...(input.probe === undefined ? {} : { probe: input.probe }),
    options: { ...input.options, now: () => new Date(AUTH_NOW_MS) },
    processes: (options) => {
      if (options.purpose !== 'login') throw new Error(`No scripted Codex process for ${options.purpose}.`);
      const next = queue.shift();
      if (!next) throw new Error('No scripted Codex login process left.');
      return next.codex;
    },
  });
  t.after(async () => {
    // A failed test can leave an attempt suspended with its five-minute deadline timer running.
    for (const iterator of open) void iterator.return?.()?.catch(() => undefined);
    await harness.dispose();
  });
  const authentication = harness.adapter.authentication;
  assert.equal(authentication.kind, 'supported');
  return {
    harness,
    authentication: authentication as CodexSupportedAuthentication,
    count: (purpose) => harness.spawned.filter((record) => record.purpose === purpose).length,
    read: (outputs) => readLogin(outputs, open),
  };
}

export interface CodexLoginAttempt {
  /** Every output read so far. */
  readonly outputs: readonly AgentProviderOutput[];
  readonly next: () => Promise<AgentProviderOutput>;
  /** Reads through Codex's prompt and returns its `awaiting_user` progress. */
  readonly untilAwaitingUser: () => Promise<AgentAuthenticationProgress>;
  /** Reads until the iterator has ended, its cleanup included. */
  readonly rest: () => Promise<readonly AgentProviderOutput[]>;
}

export function readLogin(outputs: AsyncIterable<AgentProviderOutput>, open: Set<AsyncIterator<AgentProviderOutput>>): CodexLoginAttempt {
  const iterator = outputs[Symbol.asyncIterator]();
  open.add(iterator);
  const read: AgentProviderOutput[] = [];
  const next = async () => {
    const result = await iterator.next();
    assert.equal(result.done, false, 'The login ended early.');
    read.push(result.value as AgentProviderOutput);
    return result.value as AgentProviderOutput;
  };
  return {
    outputs: read,
    next,
    async untilAwaitingUser() {
      for (;;) {
        const output = await next();
        if (output.kind === 'authentication') {
          assert.equal(output.progress.status, 'awaiting_user', JSON.stringify(output.progress));
          return output.progress;
        }
      }
    },
    rest() {
      const ending = within((async () => {
        const remaining: AgentProviderOutput[] = [];
        for (let result = await iterator.next(); !result.done; result = await iterator.next()) remaining.push(result.value);
        open.delete(iterator);
        read.push(...remaining);
        return remaining;
      })(), 'The end of the login', END_WAIT_MS);
      // Tests hold this while they assert on Codex's traffic; a failure surfaces where they await it.
      ending.catch(() => undefined);
      return ending;
    },
  };
}

/** A lifecycle type, an authentication status, or a failure's code. */
export function outcome(output: AgentProviderOutput | undefined): string | undefined {
  if (output?.kind === 'lifecycle') return output.lifecycle.type;
  if (output?.kind === 'authentication') return output.progress.error?.code ?? output.progress.status;
  return output?.kind;
}

export function progressOf(output: AgentProviderOutput | undefined): AgentAuthenticationProgress {
  assert.equal(output?.kind, 'authentication');
  return (output as Extract<AgentProviderOutput, { kind: 'authentication' }>).progress;
}

export function loginError(code: string, message: string) {
  return { code, message, category: 'authentication', recovery: { kind: 'user_action', action: 'authenticate' } };
}

export function assertNoToken(value: unknown): void {
  assert.equal(JSON.stringify(value).includes(CODEX_LOGIN_TOKEN), false, 'A Codex token reached the progress.');
}

/** True while `result` has not settled after the provider had time to settle it. */
export async function isPending(result: unknown): Promise<boolean> {
  const marker = Symbol('pending');
  const winner = await Promise.race([
    Promise.resolve(result).then(() => undefined, () => undefined),
    new Promise<symbol>((resolve) => { setTimeout(() => resolve(marker), 25); }),
  ]);
  return winner === marker;
}
