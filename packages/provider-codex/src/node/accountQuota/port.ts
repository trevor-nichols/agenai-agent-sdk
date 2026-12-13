// ------------------------------------------------------------------------------------------------
//                port.ts - Codex account observations and control-only native reads
// ------------------------------------------------------------------------------------------------

import {
  createAccountQuotaObservation,
  type AccountQuotaNativeRead,
} from '@agen-ai/provider-kit/node';
import type { AgentAccountQuotaPort } from '@agen-ai/agent-runtime';
import { awaitSignal } from '@agen-ai/provider-kit';
import type { ProviderCredentialAuthority } from '@agen-ai/provider-kit/node';
import { readCodexAccountSummary } from '../authentication/account.js';
import { CodexAppServerClient } from '../client.js';
import { waitForCodexCaller } from '../client/joinedCall.js';
import { codexMethodUnoffered } from '../client/unoffered.js';
import type { CodexDisplay, CodexTextFragment } from '../displayText.js';
import type { CodexAppServerTransport } from '../transport.js';
import { createCodexAccountQuotaNormalizer } from './normalizer.js';
import { guardCodexQuotaLabels } from './normalizerWindows.js';

/** A Codex account that has no ChatGPT quota, or a Codex without `account/rateLimits/read`. */
const INAPPLICABLE: AccountQuotaNativeRead = Object.freeze({ kind: 'status', state: 'inapplicable' });

export interface CreateCodexAccountQuotaInput {
  readonly authMode: 'chatgpt' | 'api_key';
  readonly readCredentialAuthority: () => ProviderCredentialAuthority | null;
  readonly transportFactory: (signal: AbortSignal) => Promise<CodexAppServerTransport>;
  readonly now?: () => Date;
  readonly guardLabel: (parts: readonly CodexTextFragment[]) => string;
  /** The instance's credentials, which the quota process's own configuration read extends. */
  readonly display?: CodexDisplay;
  /** Each read after the handshake waits no longer. */
  readonly requestTimeoutMs?: number;
}

export interface CodexAccountQuota {
  readonly port: AgentAccountQuotaPort;
  readonly captureObservationHandler: () => (message: unknown) => void;
  readonly revalidateCredentialAuthority: () => void;
  readonly invalidate: () => void;
  readonly dispose: () => Promise<void>;
}

export function createCodexAccountQuota(input: CreateCodexAccountQuotaInput): CodexAccountQuota {
  const readNative = async (signal: AbortSignal): Promise<AccountQuotaNativeRead> => {
    const onAccountQuotaNotification = quota.captureObservationHandler();
    const transport = await awaitSignal({
      operation: input.transportFactory(signal),
      signal,
      onLateResolution: (lateTransport) => {
        // Cancellation has already settled the read. The transport still owns
        // process termination; observe its late cleanup without reviving it.
        void lateTransport.close().catch(() => undefined);
      },
    });
    const client = new CodexAppServerClient({
      transport, idPrefix: 'agenai-codex-quota', onAccountQuotaNotification, ...(input.display === undefined ? {} : { display: input.display }),
    });
    try {
      signal.throwIfAborted();
      await client.initialize(signal);
      const within = <T>(read: (bounded: AbortSignal) => Promise<T>) => input.requestTimeoutMs === undefined
        ? read(signal) : client.withinRequestTimeout(input.requestTimeoutMs, signal, read);
      const account = await within((bounded) => readCodexAccountSummary(client, bounded));
      if (account.kind === 'signed_out') return { kind: 'status', state: 'authentication_required' };
      if (account.kind === 'not_required' || (account.kind === 'signed_in' && account.accountType === 'apiKey')) return INAPPLICABLE;
      const chatGpt = account.kind === 'signed_in' && account.accountType === 'chatgpt';
      if (!chatGpt && account.kind !== 'unsupported') return { kind: 'status', state: 'temporarily_unavailable' };
      return await within((bounded) => client.readAccountRateLimits(bounded)).then((value): AccountQuotaNativeRead => ({ kind: 'value', value }), (error) => {
        if (codexMethodUnoffered(error, 'account/rateLimits/read')) return INAPPLICABLE;
        throw error;
      });
    } finally { await client.close(); }
  };
  const quota = createAccountQuotaObservation({
    connection: input.authMode === 'api_key' ? { kind: 'inapplicable' } : {
      kind: 'credential_bound',
      readCredentialAuthority: input.readCredentialAuthority,
      readNative,
    },
    createNormalizer: createCodexAccountQuotaNormalizer,
    applyObservation: (normalizer, value, observedAt) => normalizer.applyNotification(value, observedAt),
    now: input.now,
  });
  const native = quota.port;
  if (native.kind === 'unsupported') return quota;
  const port: AgentAccountQuotaPort = Object.freeze<Extract<AgentAccountQuotaPort, { kind: 'query_and_observe' }>>({
    kind: native.kind,
    async query(request) {
      request.signal.throwIfAborted();
      const snapshot = await waitForCodexCaller(Promise.resolve(native.query(request)), request.signal);
      return guardCodexQuotaLabels(snapshot, input.guardLabel);
    },
    observe(request) {
      const observations = native.observe(request);
      return {
        [Symbol.asyncIterator]() {
          const reader = observations[Symbol.asyncIterator]();
          return {
            async next() {
              const result = await waitForCodexCaller(reader.next(), request.signal, (): IteratorReturnResult<undefined> => ({ done: true, value: undefined }));
              return result.done ? result : { done: false, value: guardCodexQuotaLabels(result.value, input.guardLabel) };
            },
            async return() { return reader.return?.() ?? { done: true, value: undefined }; },
          };
        },
      };
    },
  });
  return Object.freeze({ ...quota, port });
}
