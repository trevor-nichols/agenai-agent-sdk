// ------------------------------------------------------------------------------------------------
//                observation.ts - Bounded credential-bound account quota observation lifecycle
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { parseAgentIsoDateTime, type AgentAccountQuotaSnapshot, type AgentIsoDateTime } from '@agen-ai/agent-protocol';
import type { AgentAccountQuotaPort } from '@agen-ai/agent-runtime';

import { createLatestValueSubscriptions } from '../../concurrency/latestValueSubscriptions.js';
import { createCredentialGenerationTracker } from '../credentials/credentialGeneration.js';
import type { ProviderCredentialAuthority } from '../credentials/authority.js';
import { createAbortScope } from '../../lifecycle/abortScope.js';

export interface AccountQuotaNormalizer {
  readonly captureRead: () => number;
  readonly applyRead: (input: unknown, observedAt: AgentIsoDateTime, revision: number) => AgentAccountQuotaSnapshot;
}

export type AccountQuotaNativeRead =
  | Readonly<{ kind: 'value'; value: unknown }>
  | Readonly<{ kind: 'status'; state: 'authentication_required' | 'inapplicable' | 'temporarily_unavailable' }>;

export type AccountQuotaObservationConnection =
  | Readonly<{ kind: 'inapplicable' | 'unsupported' }>
  | Readonly<{
      kind: 'credential_bound';
      readCredentialAuthority: () => ProviderCredentialAuthority | null;
      readNative: (signal: AbortSignal) => Promise<AccountQuotaNativeRead>;
    }>;

export function createAccountQuotaObservation<Normalizer extends AccountQuotaNormalizer>(input: {
  readonly connection: AccountQuotaObservationConnection;
  readonly createNormalizer: (input: { sourceId: string }) => Normalizer;
  readonly applyObservation: (normalizer: Normalizer, value: unknown, observedAt: AgentIsoDateTime) => Readonly<{
    snapshot: AgentAccountQuotaSnapshot | null;
    refreshRequired: boolean;
  }>;
  readonly now?: () => Date;
}) {
  const connection = input.connection;
  const now = (): ReturnType<typeof parseAgentIsoDateTime> =>
    parseAgentIsoDateTime((input.now?.() ?? new Date()).toISOString());
  const lifetime = new AbortController();
  const generation = createCredentialGenerationTracker();
  let sourceId: string = randomUUID();
  let authenticated = false;
  let current: AgentAccountQuotaSnapshot | null = null;
  let normalizer = input.createNormalizer({ sourceId });
  let pending: Promise<AgentAccountQuotaSnapshot> | null = null;
  let abortRead: ((reason?: unknown) => void) | null = null;
  let publication = 0;
  const subscribers = createLatestValueSubscriptions({ current: () => current, maximumSubscribers: 8 });

  const state = (status: 'authentication_required' | 'inapplicable' | 'temporarily_unavailable'):
  AgentAccountQuotaSnapshot => Object.freeze({ schemaVersion: 1, sourceId, observedAt: now(), state: status });

  function replaceSource(next: string): void {
    if (next === sourceId) return;
    const hadObservation = current !== null;
    abortRead?.(new DOMException('Account credential authority changed.', 'AbortError'));
    sourceId = next;
    normalizer = input.createNormalizer({ sourceId });
    current = null;
    if (hadObservation) publish(state('temporarily_unavailable'));
  }

  function captureSource(): string | null {
    if (connection.kind !== 'credential_bound') return null;
    let authority: ProviderCredentialAuthority | null;
    try {
      authority = connection.readCredentialAuthority();
    } catch (error) {
      generation.invalidate();
      authenticated = false;
      replaceSource(randomUUID());
      publish(state('temporarily_unavailable'));
      throw error;
    }
    const next = authority ? generation.observe(authority) : authenticated ? randomUUID() : sourceId;
    if (!authority) generation.invalidate();
    authenticated = authority !== null;
    replaceSource(next);
    return authenticated ? sourceId : null;
  }

  function publish(snapshot: AgentAccountQuotaSnapshot): void {
    publication += 1;
    current = snapshot;
    subscribers.publish(snapshot);
  }

  function invalidate(): void {
    if (lifetime.signal.aborted || connection.kind !== 'credential_bound') return;
    generation.invalidate();
    abortRead?.(new DOMException('Account authentication changed.', 'AbortError'));
    authenticated = false;
    normalizer = input.createNormalizer({ sourceId });
    publish(state('authentication_required'));
  }

  function captureObservationHandler(): (message: unknown) => void {
    let captured: string | null;
    try { captured = captureSource(); } catch { captured = null; }
    return (message: unknown): void => {
      if (lifetime.signal.aborted || captured === null || captured !== sourceId) return;
      try {
        if (captureSource() !== captured) {
          publish(state(authenticated ? 'temporarily_unavailable' : 'authentication_required'));
          return;
        }
        const result = input.applyObservation(normalizer, message, now());
        if (result.snapshot) publish(result.snapshot);
        else if (result.refreshRequired) publish(state('temporarily_unavailable'));
      } catch { publish(state('temporarily_unavailable')); }
    };
  }

  function revalidateCredentialAuthority(): void {
    if (lifetime.signal.aborted || connection.kind !== 'credential_bound') return;
    try {
      if (captureSource() === null) publish(state('authentication_required'));
    } catch { /* captureSource already clears the old source and publishes lost authority. */ }
  }

  async function read(signal: AbortSignal): Promise<AgentAccountQuotaSnapshot> {
    const scope = createAbortScope({ ownerSignal: lifetime.signal, callerSignal: signal,
      deadline: new Date(Date.now() + 10_000) });
    let startedPublication = publication;
    const complete = (snapshot: AgentAccountQuotaSnapshot): AgentAccountQuotaSnapshot => {
      if (publication !== startedPublication && current?.sourceId === snapshot.sourceId) return current;
      current = snapshot;
      return snapshot;
    };
    try {
      scope.signal.throwIfAborted();
      if (connection.kind === 'inapplicable') return complete(state('inapplicable'));
      if (connection.kind !== 'credential_bound') return complete(state('temporarily_unavailable'));
      const captured = captureSource();
      if (captured === null) return complete(state('authentication_required'));
      startedPublication = publication;
      abortRead = scope.abort;
      const selected = normalizer;
      const revision = selected.captureRead();
      const result = await connection.readNative(scope.signal);
      scope.signal.throwIfAborted();
      if (captureSource() !== captured) {
        return complete(state(authenticated ? 'temporarily_unavailable' : 'authentication_required'));
      }
      if (publication !== startedPublication && current?.sourceId === sourceId) return current;
      return complete(result.kind === 'status' ? state(result.state) : selected.applyRead(result.value, now(), revision));
    } catch (error) {
      if (scope.signal.aborted) throw error;
      return complete(state('temporarily_unavailable'));
    } finally { abortRead = null; scope.dispose(); }
  }

  const port: AgentAccountQuotaPort = connection.kind === 'unsupported'
    ? Object.freeze({ kind: 'unsupported' })
    : Object.freeze({
        kind: 'query_and_observe',
        query({ signal }) {
          signal.throwIfAborted();
          lifetime.signal.throwIfAborted();
          if (pending) throw new Error('An account quota read is already active.');
          const operation = read(signal).finally(() => { pending = null; });
          pending = operation;
          return operation;
        },
        observe({ signal }) {
          if (!signal.aborted && !lifetime.signal.aborted) {
            try { captureSource(); } catch { /* captureSource already publishes lost authority. */ }
          }
          return subscribers.observe(signal);
        },
      });

  return Object.freeze({
    port, captureObservationHandler, revalidateCredentialAuthority, invalidate,
    async dispose(): Promise<void> {
      lifetime.abort();
      subscribers.close();
      await pending?.catch(() => undefined);
    },
  });
}
