// ------------------------------------------------------------------------------------------------
//                attempts.ts - Codex's own ChatGPT login exchange over app-server account methods
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';
import { createAgentAuthenticationOutput, type AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexCallWaiters } from '../client/joinedCall.js';
import type { CodexAppServerClient } from '../client.js';
import { codexMethodUnoffered, CodexUnsupportedError, codexVariantUnoffered } from '../client/unoffered.js';
import {
  codexRecord,
  codexString,
  isCodexAppServerNotification,
  type CodexAppServerInboundMessage,
} from '../protocol.js';

export type CodexLoginFlow = 'browser' | 'device_code';

/** What Codex returned from `account/login/start`: its login id and the URL (and code) the user opens. */
export interface CodexLoginStart {
  readonly loginId: string;
  readonly verificationUrl: string;
  readonly userCode?: string;
}

/** Codex's answer to the login start; a Codex that definitively does not offer the login throws `CodexUnsupportedError`. */
export async function startCodexLogin(
  client: CodexAppServerClient,
  flow: CodexLoginFlow,
  waiters: CodexCallWaiters<'login'>,
): Promise<unknown> {
  try {
    return await (flow === 'browser'
      ? client.startChatGptBrowserLogin({ waiters })
      : client.startChatGptDeviceCodeLogin({ waiters }));
  } catch (error) {
    if (codexMethodUnoffered(error, 'account/login/start')) {
      throw new CodexUnsupportedError('codex_login_unsupported', 'The running Codex does not offer account/login/start.', { cause: error });
    }
    if (codexVariantUnoffered(error, 'account/login/start', flow === 'browser' ? 'chatgpt' : 'chatgptDeviceCode')) {
      throw new CodexUnsupportedError('codex_login_flow_unsupported',
        `The running Codex does not offer the ${flow === 'browser' ? 'browser' : 'device-code'} login.`, { cause: error });
    }
    throw error;
  }
}

/** `{ type: 'chatgpt' }` answers `{ authUrl, loginId }`; `{ type: 'chatgptDeviceCode' }` answers `{ verificationUrl, userCode, loginId }`. */
export function codexLoginStartDetails(flow: CodexLoginFlow, result: unknown): CodexLoginStart {
  const record = codexRecord(result);
  const loginId = codexString(record.loginId);
  if (flow === 'browser') {
    const authUrl = codexString(record.authUrl);
    if (!loginId || !authUrl) throw new Error('codex_login_start_invalid');
    return { loginId, verificationUrl: authUrl };
  }
  const verificationUrl = codexString(record.verificationUrl);
  const userCode = codexString(record.userCode);
  if (!loginId || !verificationUrl || !userCode) throw new Error('codex_login_start_invalid');
  return { loginId, verificationUrl, userCode };
}

export type CodexLoginCompletion = Readonly<{ outcome: 'succeeded' | 'failed' | 'unrecognized' }>;

/** Codex's `account/login/completed` for this login; its error text is never read. */
export function codexLoginCompletion(
  message: CodexAppServerInboundMessage,
  loginId: string,
): CodexLoginCompletion | null {
  if (!isCodexAppServerNotification(message) || message.method !== 'account/login/completed') return null;
  const params = codexRecord(message.params);
  if (codexString(params.loginId) !== loginId) return null;
  return { outcome: params.success === true ? 'succeeded' : params.success === false ? 'failed' : 'unrecognized' };
}

export async function waitForCodexLoginCompletion(input: {
  readonly client: CodexAppServerClient;
  readonly loginId: string;
  readonly signal: AbortSignal;
}): Promise<CodexLoginCompletion> {
  while (true) {
    const completed = codexLoginCompletion(await input.client.readMessage(input.signal), input.loginId);
    if (completed) return completed;
  }
}

export function codexLoginError(code: string, message: string): AgentError {
  return {
    code,
    message,
    category: 'authentication',
    recovery: { kind: 'user_action', action: 'authenticate' },
  };
}

export function codexAuthenticationOutput(input: {
  readonly attemptId: string;
  readonly status: 'awaiting_user' | 'completed' | 'failed' | 'canceled' | 'expired';
  readonly occurredAt: string;
  readonly providerLoginId?: string;
  readonly login?: CodexLoginStart;
  readonly flow?: CodexLoginFlow;
  readonly expiresAt?: string;
  readonly accountLabel?: string;
  readonly error?: AgentError;
}): AgentProviderOutput {
  const login = input.status === 'awaiting_user' ? input.login : undefined;
  return createAgentAuthenticationOutput({
    attemptId: input.attemptId,
    status: input.status,
    occurredAt: input.occurredAt,
    ...(input.providerLoginId === undefined ? {} : { providerLoginId: input.providerLoginId }),
    ...(login === undefined ? {} : {
      verificationUrl: login.verificationUrl,
      ...(login.userCode === undefined ? {} : { userCode: login.userCode }),
      interaction: input.flow === 'browser'
        ? { kind: 'browser', url: login.verificationUrl }
        : { kind: 'device_code', verificationUrl: login.verificationUrl, userCode: login.userCode! },
    }),
    ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    ...(input.accountLabel === undefined ? {} : { accountLabel: input.accountLabel }),
    ...(input.error === undefined ? {} : { error: input.error }),
  });
}
