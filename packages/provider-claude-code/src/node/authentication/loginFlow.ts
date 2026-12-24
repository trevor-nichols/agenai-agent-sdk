// ------------------------------------------------------------------------------------------------
//                loginFlow.ts - Claude's own login command for the user's terminal, confirmed by status
// ------------------------------------------------------------------------------------------------
// The user runs the native command in their terminal. Only a changed account on the selected
// route can confirm a login. Claude's status reports the resulting credential, never an SSO ceremony.

import { setTimeout as delay } from 'node:timers/promises';

import type { AgentError } from '@agen-ai/agent-protocol';
import {
  createAgentAuthenticationOutput,
  type AgentAuthenticationInteraction,
  type AgentProviderAuthenticationMethod,
  type AgentProviderAuthenticationStartInput,
  type AgentProviderOutput,
} from '@agen-ai/agent-runtime';
import { createAbortScope } from '@agen-ai/provider-kit';

import { claudeCodePublication, claudeCodePublished, claudeCodePublishedValue, type ClaudeCodeDraft } from '../credentials.js';
import { claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';
import { claudeCodeAuthenticationError, type ClaudeCodeAccountObservation, type ClaudeCodeAuthenticationInput } from './types.js';

export type ClaudeCodeLoginResult =
  | Readonly<{ status: 'completed'; planLabel?: ClaudeCodeFitted }>
  | Readonly<{ status: 'canceled' | 'expired' }>
  | Readonly<{ status: 'failed'; error: AgentError }>;

export interface ClaudeCodeLoginAttempt {
  readonly id: string;
  /** Settles once polling stopped and its status process has been handed back. */
  readonly finished: Promise<ClaudeCodeLoginResult>;
  readonly prompt: Promise<AgentProviderOutput | undefined>;
}

export type ClaudeCodeLoginCommand = Extract<AgentAuthenticationInteraction, { kind: 'command' }>;

export interface ClaudeCodeLoginInput {
  readonly request: AgentProviderAuthenticationStartInput;
  readonly ownerSignal: AbortSignal;
  readonly lifetime: AbortSignal;
  readonly commandPath: string | undefined;
  readonly configDir?: string;
  readonly loginMethods: ClaudeCodeAuthenticationInput['loginMethods'];
  readonly onChanged: () => void;
  /** A status read the signal stops; undefined when it did. */
  readonly observe: (signal: AbortSignal) => Promise<ClaudeCodeAccountObservation | undefined>;
  readonly redact: (text: string) => string;
  /** A content-free notice: the login command held a credential, so the prompt goes without it. */
  readonly omitted: () => void;
  readonly now: () => Date;
  readonly loginPollMs: number;
  readonly loginTimeoutMs: number;
}

const METHODS = [
  { methodId: 'claudeai', label: 'Claude subscription', defaultForFlow: true },
  { methodId: 'console', label: 'Anthropic Console (API usage billing)' },
  { methodId: 'sso', label: 'SSO' },
] as const;

export function claudeCodeLoginMethods(flags: readonly string[]): readonly AgentProviderAuthenticationMethod[] {
  return METHODS.filter(({ methodId }) => flags.includes(`--${methodId}`)).map((method) =>
    claudeCodePublishedValue<AgentProviderAuthenticationMethod>({
      ...method, flow: 'terminal', label: claudeCodeProviderFitted(method.label),
    }));
}

function loginCommand(input: {
  readonly commandPath: string;
  readonly configDir?: string;
  readonly methodId?: string;
}): ClaudeCodeLoginCommand {
  const login = [input.commandPath, 'auth', 'login', ...(input.methodId ? [`--${input.methodId}`] : [])];
  return input.configDir === undefined
    ? { kind: 'command', command: login[0]!, args: login.slice(1) }
    : { kind: 'command', command: '/usr/bin/env', args: [`CLAUDE_CONFIG_DIR=${input.configDir}`, ...login] };
}

export function startClaudeCodeLogin(input: ClaudeCodeLoginInput): ClaudeCodeLoginAttempt {
  const { request } = input;
  const deadline = new Date(request.deadlineAt === undefined ? Date.now() + input.loginTimeoutMs : Date.parse(request.deadlineAt));
  const scope = createAbortScope({
    ownerSignal: input.ownerSignal,
    callerSignal: input.lifetime,
    deadline,
  });
  const prompted = Promise.withResolvers<ClaudeCodeLoginCommand | undefined>();
  const failed = (code: string, message: string): ClaudeCodeLoginResult =>
    ({ status: 'failed', error: claudeCodeAuthenticationError(code, message) });
  const completed = (after: ClaudeCodeAccountObservation): ClaudeCodeLoginResult =>
    ({ status: 'completed', ...(after.status.planLabel === undefined ? {} : { planLabel: after.status.planLabel }) });

  function stopped(): ClaudeCodeLoginResult {
    const reason: unknown = scope.signal.reason;
    return { status: reason instanceof DOMException && reason.name === 'TimeoutError' ? 'expired' : 'canceled' };
  }

  const finished = (async (): Promise<ClaudeCodeLoginResult> => {
    try {
      if (scope.signal.aborted) return stopped();
      if (input.commandPath === undefined) {
        return failed('claude_code_executable_not_found', 'The installed Claude Code executable was not found.');
      }
      const flags = await input.loginMethods(scope.signal);
      if (scope.signal.aborted) return stopped();
      if (flags === undefined) return failed('claude_code_login_help_probe_failed', 'Claude Code could not list its sign-in methods.');
      const methods = claudeCodeLoginMethods(flags);
      const selected = methods.find((method) => request.methodId === undefined ? method.defaultForFlow : method.methodId === request.methodId);
      if (request.methodId !== undefined && !selected) {
        return failed('claude_code_login_method_unsupported', 'The installed Claude Code CLI does not offer that sign-in method.');
      }
      const before = await input.observe(scope.signal);
      if (scope.signal.aborted || before === undefined) return stopped();
      if (before.fingerprint === undefined) {
        return failed('claude_code_login_status_unavailable', 'Claude Code did not report its sign-in state before the login.');
      }
      prompted.resolve(loginCommand({
        commandPath: input.commandPath, ...(input.configDir === undefined ? {} : { configDir: input.configDir }),
        ...(selected ? { methodId: selected.methodId } : {}),
      }));
      while (!scope.signal.aborted) {
        await delay(input.loginPollMs, undefined, { signal: scope.signal }).catch(() => undefined);
        if (scope.signal.aborted) break;
        const after = await input.observe(scope.signal);
        if (scope.signal.aborted || !after?.fingerprint || after.fingerprint === before.fingerprint) continue;
        if (after.status.state !== 'authenticated') continue;
        if (!selected && after.status.method !== 'harness_login') continue;
        input.onChanged();
        if (selected?.methodId === 'sso') {
          return failed('claude_code_login_sso_unverified', 'Claude Code reports a changed account but cannot confirm SSO.');
        }
        if (selected && selected.methodId !== after.loginRoute) {
          return failed('claude_code_login_route_mismatch', 'Claude Code did not confirm the selected sign-in method.');
        }
        return completed(after);
      }
      return stopped();
    } finally {
      prompted.resolve(undefined);
      scope.dispose();
    }
  })();

  const prompt = prompted.promise.then((interaction) => {
    if (scope.signal.aborted || !interaction) return undefined;
    const shown = [interaction.command, ...interaction.args].every((part) => input.redact(part) === part);
    if (!shown) input.omitted();
    return claudeCodeLoginProgress(request.attemptId, input.now(), {
      status: 'awaiting_user', ...(shown ? { interaction } : {}), expiresAt: deadline.toISOString(),
    });
  });
  return { id: request.attemptId, finished, prompt };
}

type Progress = Omit<Parameters<typeof createAgentAuthenticationOutput>[0], 'attemptId' | 'occurredAt'>;
export function claudeCodeLoginProgress(attemptId: string, now: Date, data: ClaudeCodeDraft<Progress>): AgentProviderOutput {
  return claudeCodePublished(() => createAgentAuthenticationOutput({ ...claudeCodePublication<Progress>(data), attemptId, occurredAt: now.toISOString() }));
}
