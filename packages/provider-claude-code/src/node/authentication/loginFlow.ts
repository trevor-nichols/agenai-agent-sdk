// ------------------------------------------------------------------------------------------------
//                loginFlow.ts - Claude's own login command for the user's terminal, confirmed by status
// ------------------------------------------------------------------------------------------------
// Spike decision M11-7 is pending, so the provider never spawns `claude auth login` or emulates a
// terminal. It shows the harness's own command, then polls `auth status --json` until a harness login
// appears that differs from the account seen before the attempt (checklist 5).

import { setTimeout as delay } from 'node:timers/promises';

import type { AgentError } from '@agen-ai/agent-protocol';
import {
  createAgentAuthenticationOutput,
  type AgentAuthenticationInteraction,
  type AgentProviderAuthenticationStartInput,
  type AgentProviderOutput,
} from '@agen-ai/agent-runtime';
import { createAbortScope } from '@agen-ai/provider-kit';

import { claudeCodePublication, claudeCodePublished, type ClaudeCodeDraft } from '../credentials.js';
import type { ClaudeCodeFitted } from '../fit.js';
import { claudeCodeAuthenticationError, type ClaudeCodeAccountObservation } from './types.js';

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
  readonly interaction: ClaudeCodeLoginCommand | undefined;
  /** A status read the signal stops; undefined when it did. */
  readonly observe: (signal: AbortSignal) => Promise<ClaudeCodeAccountObservation | undefined>;
  readonly redact: (text: string) => string;
  /** A content-free notice: the login command held a credential, so the prompt goes without it. */
  readonly omitted: () => void;
  readonly now: () => Date;
  readonly loginPollMs: number;
  readonly loginTimeoutMs: number;
}

function isNewLogin(
  before: ClaudeCodeAccountObservation,
  after: ClaudeCodeAccountObservation | undefined,
): after is ClaudeCodeAccountObservation {
  return after?.status.method === 'harness_login' && after.fingerprint !== undefined && after.fingerprint !== before.fingerprint;
}

export function claudeCodeLoginCommand(input: {
  readonly commandPath: string | undefined;
  readonly configDir?: string;
  readonly loginMethods: readonly string[];
}): ClaudeCodeLoginCommand | undefined {
  if (input.commandPath === undefined) return undefined;
  const login = [input.commandPath, 'auth', 'login', ...(input.loginMethods.includes('--claudeai') ? ['--claudeai'] : [])];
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
  const prompted = Promise.withResolvers<boolean>();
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
      const { interaction } = input;
      if (interaction === undefined) {
        return failed('claude_code_executable_not_found', 'The installed Claude Code executable was not found.');
      }
      const before = await input.observe(scope.signal);
      if (scope.signal.aborted || before === undefined) return stopped();
      if (before.fingerprint === undefined) {
        return failed('claude_code_login_status_unavailable', 'Claude Code did not report its sign-in state before the login.');
      }
      prompted.resolve(true);
      while (!scope.signal.aborted) {
        await delay(input.loginPollMs, undefined, { signal: scope.signal }).catch(() => undefined);
        if (scope.signal.aborted) break;
        const after = await input.observe(scope.signal);
        if (!scope.signal.aborted && isNewLogin(before, after)) return completed(after);
      }
      return stopped();
    } finally {
      prompted.resolve(false);
      scope.dispose();
    }
  })();

  const prompt = prompted.promise.then((show) => {
    const interaction = input.interaction;
    if (!show || scope.signal.aborted || !interaction) return undefined;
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
