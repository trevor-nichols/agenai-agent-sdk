// ------------------------------------------------------------------------------------------------
//                loginFlow.ts - Grok's browser and device-code login, with owned cancellation
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';
import {
  createAgentAuthenticationOutput,
  createAgentLifecycleOutput,
  type AgentProviderAuthenticationStartInput,
  type AgentProviderOutput,
} from '@agen-ai/agent-runtime';
import { createAbortScope } from '@agen-ai/provider-kit';

import {
  type GrokBuildAuthenticationOptions,
} from './command.js';
import { createLoginOutput } from './output.js';
import { GROK_BUILD_ACCOUNT_LABEL, type GrokBuildAccount } from './state.js';
import type { GrokBuildAccountOwnership } from './ownership.js';

const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;

type LoginResult =
  | Readonly<{ status: 'completed'; accountLabel: string }>
  | Readonly<{ status: 'failed'; error: AgentError }>
  | Readonly<{ status: 'canceled' | 'expired' }>
  | Readonly<{ status: 'accepted' }>;

export interface GrokBuildLoginAttempt {
  readonly id: string;
  readonly cancel: (reason?: unknown) => void;
  readonly finished: Promise<LoginResult>;
  reconcileCancellation(account?: GrokBuildAccount): Promise<LoginResult>;
  outputs(): AsyncIterable<AgentProviderOutput>;
}

export function grokBuildAuthenticationError(code: string, message: string): AgentError {
  return { category: 'authentication', code, message, recovery: { kind: 'retry' } };
}

function stopResult(signal: AbortSignal): LoginResult {
  return {
    status: signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
      ? 'expired' : 'canceled',
  };
}

export function startGrokBuildLogin(input: {
  readonly request: AgentProviderAuthenticationStartInput;
  readonly options: GrokBuildAuthenticationOptions;
  readonly ownerSignal: AbortSignal;
  readonly account: GrokBuildAccountOwnership;
}): GrokBuildLoginAttempt {
  const { request, options, ownerSignal, account } = input;
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const deadline = request.deadlineAt === undefined
    ? new Date(Date.now() + (options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS))
    : new Date(request.deadlineAt);
  const scope = createAbortScope({
    ownerSignal,
    ...(request.signal === undefined ? {} : { callerSignal: request.signal }),
    deadline,
  });
  const progress = (data: Omit<Parameters<typeof createAgentAuthenticationOutput>[0], 'attemptId' | 'occurredAt'>) =>
    createAgentAuthenticationOutput({ ...data, attemptId: request.attemptId, occurredAt: now() });

  async function begin() {
    if (scope.signal.aborted) return { kind: 'stopped' as const };
    if (request.flow === 'terminal') return { kind: 'unavailable' as const };
    const accountBefore = await account.read(scope.signal);
    if (scope.signal.aborted) return { kind: 'stopped' as const };
    const output = createLoginOutput(request.flow);
    try {
      return { kind: 'running' as const, command: account.login(request.flow === 'device_code', scope.signal, output), output, accountBefore };
    } catch {
      return { kind: 'unavailable' as const };
    }
  }

  const starting = begin();
  const wasCanceled = () => scope.signal.aborted || request.signal?.aborted === true || ownerSignal.aborted;
  function reconcileAccount(before: GrokBuildAccount, after: GrokBuildAccount, stopped: boolean): LoginResult | undefined {
    const comparison = account.compare(before, after);
    if (stopped ? comparison === 'signed_in' : after.status === 'signed_in') {
      return { status: 'completed', accountLabel: GROK_BUILD_ACCOUNT_LABEL };
    }
    if (!stopped) return undefined;
    return comparison === 'unchanged' ? stopResult(scope.signal) : { status: 'accepted' };
  }
  const finished = (async (): Promise<LoginResult> => {
    const native = await starting;
    if (native.kind === 'stopped') return stopResult(scope.signal);
    if (native.kind === 'unavailable') {
      const error = grokBuildAuthenticationError('grok_build_login_failed', 'Grok Build could not start its sign-in command.');
      return { status: 'failed', error };
    }
    const result = await native.command.finished;
    const stopped = result.stopped || wasCanceled();
    if (!stopped && result.exit?.code !== 0) {
      const error = grokBuildAuthenticationError('grok_build_login_failed', 'Grok Build did not finish signing in successfully.');
      return { status: 'failed', error };
    }
    // Grok can save sign-in before exiting, including when a signal stops it. Confirmation has its own deadline.
    scope.dispose();
    const accountAfter = await account.read();
    const outcome = reconcileAccount(native.accountBefore, accountAfter, stopped || wasCanceled());
    if (outcome) return outcome;
    const error = grokBuildAuthenticationError('grok_build_login_not_stored', 'Grok Build did not confirm a saved sign-in.');
    await native.command.reportFailure(error.code);
    return { status: 'failed', error };
  })().finally(scope.dispose);

  return {
    id: request.attemptId,
    cancel: (reason) => account.cancel(scope.abort, reason),
    finished,
    async reconcileCancellation(observed) {
      const native = await starting.catch(() => undefined);
      return native?.kind === 'running'
        ? reconcileAccount(native.accountBefore, observed ?? await account.read(), true) ?? stopResult(scope.signal)
        : stopResult(scope.signal);
    },
    async *outputs() {
      try {
        const native = await starting;
        if (native.kind === 'running' && native.command.started) {
          yield createAgentLifecycleOutput({ type: 'process.started', occurredAt: now() });
          const interaction = await Promise.race([
            native.output.interaction,
            finished.then(() => null),
          ]);
          if (interaction !== null && !scope.signal.aborted
            && Object.values(interaction).every((value) => (options.credentialGuard?.redact(value) ?? value) === value)) {
            yield progress({
              status: 'awaiting_user',
              interaction,
              expiresAt: deadline.toISOString(),
              ...(interaction.kind === 'device_code'
                ? { verificationUrl: interaction.verificationUrl, userCode: interaction.userCode }
                : { verificationUrl: interaction.url }),
            });
          }
        }
        const result = await finished;
        if (result.status !== 'accepted') yield progress(result);
      } finally {
        scope.abort();
        await finished;
      }
    },
  };
}
