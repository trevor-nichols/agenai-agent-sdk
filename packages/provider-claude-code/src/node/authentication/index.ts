// ------------------------------------------------------------------------------------------------
//                index.ts - Claude Code's native authentication port and independently readable state
// ------------------------------------------------------------------------------------------------
// Claude Code performs and stores every login itself (D32). State reads run their own bounded status
// command and never wait on a login iterator (D47); logins and sign-outs hold the config home.

import {
  createAgentAuthenticationState,
  throwIfAgentOperationAborted,
  type AgentInstanceAuthenticationStatePort,
  type AgentProviderOperationResult,
} from '@agen-ai/agent-runtime';

import { claudeCodePublished, claudeCodePublishedField } from '../credentials.js';
import { ClaudeCodeProviderError } from '../errors.js';
import { CLAUDE_CODE_CALLBACK_FAILED, invokeClaudeCodeCallback, emitClaudeCodeDiagnostic, type ClaudeCodeDiagnostic } from '../diagnostics.js';
import {
  claudeCodeLoginMethods,
  claudeCodeLoginProgress,
  startClaudeCodeLogin,
  type ClaudeCodeLoginResult,
} from './loginFlow.js';
import {
  claudeCodeBackgroundWrite, createClaudeCodeWriteOwner, ownClaudeCodeReceipt, waitForClaudeCodeCaller, type ClaudeCodeWriteOwner,
} from '../session/callerWait.js';
import { cancelEndedClaudeCodeLogin, claudeCodeLoginCancelResult, createClaudeCodeLoginDelivery } from './loginDelivery.js';
import { createClaudeCodeInFlight, sendClaudeCodeWrite } from '../session/sent.js';
import { claimClaudeCodeHome, claudeCodeHomeKey } from './ownership.js';
import { createClaudeCodeSignOut } from './signOut.js';
import { observeClaudeCodeAccount } from './status.js';
import {
  claudeCodeAuthenticationError,
  type ClaudeCodeAuthenticationInput,
  type ClaudeCodeAuthenticationOwner,
  type ClaudeCodeAuthStatus,
} from './types.js';

export type { ClaudeCodeAuthenticationInput, ClaudeCodeAuthenticationOwner, ClaudeCodeAuthStatus } from './types.js';

const DEFAULT_STATUS_TIMEOUT_MS = 10_000;
const DEFAULT_LOGOUT_TIMEOUT_MS = 30_000;
const DEFAULT_LOGIN_POLL_MS = 2_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 600_000;
const LOGIN_FLOWS = Object.freeze(['terminal'] as const);

type Authentication = ClaudeCodeAuthenticationOwner['authentication'];

export function createClaudeCodeAuthentication(input: ClaudeCodeAuthenticationInput): ClaudeCodeAuthenticationOwner {
  const redact = (text: string) => input.guard?.redact(text) ?? text;
  const now = () => input.now?.() ?? new Date();
  const reportedOnce = new Set<string>();
  const report = (diagnostic: ClaudeCodeDiagnostic, once = false) => {
    if (once && reportedOnce.has(diagnostic.reasonCode)) return;
    if (once) reportedOnce.add(diagnostic.reasonCode);
    emitClaudeCodeDiagnostic({
      harnessLogs: input.harnessLogs,
      ...(input.onDiagnostic === undefined ? {} : { onDiagnostic: input.onDiagnostic }),
      ...(input.guard === undefined ? {} : { guard: input.guard }),
    }, diagnostic);
  };

  const changed = () => invokeClaudeCodeCallback(() => report({
    reasonCode: CLAUDE_CODE_CALLBACK_FAILED, exitCode: null, signal: null, stderrBytes: 0, harnessLogs: input.harnessLogs,
  }), input.onChanged);

  const reportLate = (operation: string, outcome: string) => report({
    reasonCode: 'claude_code_abandoned_call_settled', exitCode: null, signal: null, stderrBytes: 0,
    harnessLogs: input.harnessLogs, operation, outcome,
  });
  const work = new Set<Promise<unknown>>();
  function track<Value>(promise: Promise<Value>): Promise<Value> {
    work.add(promise);
    const forget = () => { work.delete(promise); };
    promise.then(forget, forget);
    return promise;
  }
  const reader = {
    commandPath: input.commandPath, env: input.env, cwd: input.cwd, harnessLogs: input.harnessLogs,
    timeoutMs: input.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS, redact, report,
    ...(input.beforeStart ? { beforeStart: input.beforeStart } : {}), ...(input.processes ? { registry: input.processes } : {}),
  };
  const owe = (operation: string, receipt: Promise<unknown>) => {
    track(receipt);
    void input.owe?.(operation, receipt);
  };
  /**
   * One `claude auth status` read for `owner`: the reading caller's, or the background owner for a read that another operation's own
   * receipt reports (a sign-out's confirming read, a sign-in attempt's account reads).
   */
  const observe = (signal: AbortSignal | undefined, owner: ClaudeCodeWriteOwner) =>
    sendClaudeCodeWrite<Awaited<ReturnType<typeof observeClaudeCodeAccount>>>('auth_status', ({ promise, resolve }) => {
      ownClaudeCodeReceipt([owner], 'auth_status', promise, (result) => result?.status.state ?? 'canceled', reportLate);
      resolve(observeClaudeCodeAccount(reader, signal === undefined ? input.instance : AbortSignal.any([input.instance, signal])));
    }, owe);
  const reads = createClaudeCodeInFlight<'status', { receipt: ReturnType<typeof observe>; owner: ClaudeCodeWriteOwner }>();
  const confirm = () => observe(undefined, claudeCodeBackgroundWrite);
  const claimHome = () => claimClaudeCodeHome(claudeCodeHomeKey(input));

  async function readStatus(signal?: AbortSignal): Promise<ClaudeCodeAuthStatus> {
    input.instance.throwIfAborted();
    signal?.throwIfAborted();
    const existing = reads.get('status');
    const owner = existing?.owner ?? createClaudeCodeWriteOwner();
    const leave = owner.enter();
    const receipt = existing?.receipt ?? observe(undefined, owner);
    if (!existing) reads.start('status', { receipt, owner }, receipt);
    const observed = await waitForClaudeCodeCaller(receipt, signal, undefined, leave);
    if (observed === undefined) throw input.instance.reason;
    return observed.status;
  }

  const authenticationState: AgentInstanceAuthenticationStatePort = Object.freeze({
    async read(readInput?: Readonly<{ signal?: AbortSignal }>) {
      const status = await readStatus(readInput?.signal);
      const checkedAt = now().toISOString();
      return claudeCodePublished(() => createAgentAuthenticationState(status.state === 'authenticated' && status.method !== undefined
        ? {
            status: 'authenticated', checkedAt, method: status.method,
            ...(status.planLabel === undefined ? {} : { planLabel: claudeCodePublishedField(status.planLabel, 'planLabel') }),
          }
        : { status: status.state === 'authenticated' ? 'unknown' : status.state, checkedAt }));
    },
  });

  /**
   * Every attempt this instance ran: a running one whole, an ended one only as what a later cancel of it returns, so a cancel after
   * it ended still receives its outcome and its id is never reused.
   */
  const attempts = new Map<string, { readonly running: ReturnType<typeof createClaudeCodeLoginDelivery> } | { readonly ended: AgentProviderOperationResult }>();
  let active = false;
  const failedResult = (code: string, message: string): AgentProviderOperationResult =>
    ({ status: 'failed', error: claudeCodeAuthenticationError(code, message) });
  const failedLogin = (code: string, message: string): ClaudeCodeLoginResult =>
    ({ status: 'failed', error: claudeCodeAuthenticationError(code, message) });

  const logout = createClaudeCodeSignOut({
    commandPath: input.commandPath, env: input.env, cwd: input.cwd, harnessLogs: input.harnessLogs,
    timeoutMs: input.logoutTimeoutMs ?? DEFAULT_LOGOUT_TIMEOUT_MS, ownerSignal: input.instance,
    ...(input.beforeStart ? { beforeStart: input.beforeStart } : {}), ...(input.processes ? { registry: input.processes } : {}),
    claim: claimHome, confirm, owe, reportLate, disposalWrites: input.disposalWrites ?? claudeCodeBackgroundWrite, redact, report: (diagnostic) => report(diagnostic), onCompleted: changed,
  });

  const authentication: Authentication = {
    kind: 'supported',
    async listMethods(options) {
      const signal = options?.signal ? AbortSignal.any([input.instance, options.signal]) : input.instance;
      signal.throwIfAborted();
      if (input.commandPath() === undefined) throw new ClaudeCodeProviderError('claude_code_executable_not_found', 'The installed Claude Code executable was not found.');
      const pending = track(input.loginMethods(signal));
      const flags = await waitForClaudeCodeCaller(pending, signal);
      if (flags === undefined) throw new ClaudeCodeProviderError('claude_code_login_help_probe_failed', 'Claude Code could not list its sign-in methods.');
      return claudeCodeLoginMethods(flags);
    },
    start(request) {
      input.instance.throwIfAborted();
      request.signal?.throwIfAborted();
      const publish = (result: ClaudeCodeLoginResult) => claudeCodeLoginProgress(request.attemptId, now(), result.status !== 'completed' ? result : {
        status: 'completed', ...(result.planLabel === undefined ? {} : { accountLabel: result.planLabel }),
      });
      const refuse = async function* (error: ClaudeCodeLoginResult) { yield publish(error); };
      if (request.flow !== 'terminal') {
        return refuse(failedLogin('claude_code_login_flow_unsupported', 'Claude Code signs in only through its terminal login.'));
      }
      if (attempts.has(request.attemptId)) {
        return refuse(failedLogin('claude_code_login_attempt_reused', 'That Claude Code sign-in attempt already ran.'));
      }
      const failed = () => failedLogin('claude_code_login_failed', 'Claude Code could not confirm the login.');
      const attempt = createClaudeCodeLoginDelivery({
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        instance: input.instance, publish, failed, report: (result) => reportLate('login', result.status),
        async run(lifetime, prompt) {
          const release = active ? undefined : claimHome();
          if (!release) return failedLogin('claude_code_login_in_progress', 'Claude Code is already changing its sign-in.');
          active = true;
          try {
            const login = startClaudeCodeLogin({
              request, ownerSignal: input.instance, lifetime, observe: (signal) => observe(signal, claudeCodeBackgroundWrite), redact, now,
              omitted: () => report({ reasonCode: 'claude_code_login_command_private', exitCode: null, signal: null, stderrBytes: 0, harnessLogs: input.harnessLogs }),
              commandPath: input.commandPath(), loginMethods: input.loginMethods, onChanged: changed,
              ...(input.configDir === undefined ? {} : { configDir: input.configDir }),
              loginPollMs: input.loginPollMs ?? DEFAULT_LOGIN_POLL_MS,
              loginTimeoutMs: input.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
            });
            void login.prompt.then((output) => { if (output) prompt(output); }, () => undefined);
            return await login.finished;
          } finally {
            active = false;
            release();
          }
        },
      });
      attempts.set(request.attemptId, { running: attempt });
      void track(attempt.finished.then((result) => { attempts.set(request.attemptId, { ended: claudeCodeLoginCancelResult(result) }); }));
      return attempt.outputs;
    },
    cancel(request) {
      const attempt = attempts.get(request.attemptId);
      if (attempt === undefined) return failedResult('claude_code_login_attempt_unknown', 'No Claude Code sign-in attempt has that id.');
      return 'running' in attempt ? attempt.running.cancel(request.signal) : cancelEndedClaudeCodeLogin(attempt.ended, request.signal);
    },
    async signOut(signOutInput) {
      input.instance.throwIfAborted();
      throwIfAgentOperationAborted(signOutInput?.signal);
      if (active) {
        return failedResult('claude_code_login_in_progress', 'Finish the Claude Code sign-in before signing out.');
      }
      return logout.run(signOutInput?.signal);
    },
  };

  return Object.freeze({
    authentication: Object.freeze(authentication),
    authenticationState,
    readStatus,
    loginFlows: LOGIN_FLOWS,
    async dispose() {
      while (work.size > 0) await Promise.allSettled([...work]);
    },
  });
}
