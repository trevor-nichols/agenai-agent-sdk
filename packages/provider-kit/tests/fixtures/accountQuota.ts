// ------------------------------------------------------------------------------------------------
//                accountQuota.ts - Credential-bound quota observation fixtures
// ------------------------------------------------------------------------------------------------

import {
  parseAgentAccountQuotaSnapshot,
  parseAgentIsoDateTime,
  type AgentAccountQuotaSnapshot,
  type AgentIsoDateTime,
} from '@agen-ai/agent-protocol';
import type { AgentAccountQuotaPort } from '@agen-ai/agent-runtime';

import {
  createAccountQuotaObservation,
  type AccountQuotaNativeRead,
  type AccountQuotaNormalizer,
} from '../../src/node/index.js';
import type { ProviderCredentialAuthority } from '../../src/node/index.js';

const OBSERVED_AT = parseAgentIsoDateTime('2026-09-07T12:00:00.000Z');
export const AUTHORITY: ProviderCredentialAuthority = Object.freeze({
  device: 17,
  inode: 23,
  contentDigest: 'a'.repeat(64),
});

type ValidValue = Readonly<{ kind: 'valid'; marker: string }>;

interface TestNormalizer extends AccountQuotaNormalizer {
  readonly applyObservation: (
    input: unknown,
    observedAt: AgentIsoDateTime,
  ) => Readonly<{
    readonly snapshot: AgentAccountQuotaSnapshot;
    readonly refreshRequired: boolean;
  }>;
  readonly current: () => AgentAccountQuotaSnapshot | null;
  readonly readApplications: () => number;
  readonly observationApplications: () => number;
}

export function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Value>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

export function validValue(marker: string): ValidValue {
  return { kind: 'valid', marker };
}

function isValidValue(input: unknown): input is ValidValue {
  return input !== null
    && typeof input === 'object'
    && !Array.isArray(input)
    && (input as { kind?: unknown }).kind === 'valid'
    && typeof (input as { marker?: unknown }).marker === 'string';
}

function availableSnapshot(
  sourceId: string,
  observedAt: AgentIsoDateTime,
  marker: string,
): AgentAccountQuotaSnapshot {
  return parseAgentAccountQuotaSnapshot({
    schemaVersion: 1,
    sourceId,
    observedAt,
    state: 'available',
    completeness: 'complete',
    accountLabel: marker,
    windows: [],
    allowance: { included: 'unknown', extra: 'unknown', reserve: 'unknown' },
  });
}

function unavailableSnapshot(
  sourceId: string,
  observedAt: AgentIsoDateTime,
  state: 'authentication_required' | 'temporarily_unavailable',
): AgentAccountQuotaSnapshot {
  return parseAgentAccountQuotaSnapshot({
    schemaVersion: 1,
    sourceId,
    observedAt,
    state,
  });
}

function createTestNormalizer(sourceId: string): TestNormalizer {
  let revision = 0;
  let current: AgentAccountQuotaSnapshot | null = null;
  let readCount = 0;
  let observationCount = 0;

  function applyValue(
    input: unknown,
    observedAt: AgentIsoDateTime,
    capturedRevision?: number,
  ): AgentAccountQuotaSnapshot {
    if (capturedRevision !== undefined && capturedRevision !== revision) {
      return current ?? unavailableSnapshot(sourceId, observedAt, 'temporarily_unavailable');
    }
    if (!isValidValue(input)) throw new TypeError('test native quota value is malformed');
    revision += 1;
    current = availableSnapshot(sourceId, observedAt, input.marker);
    return current;
  }

  return {
    captureRead: () => revision,
    applyRead: (input, observedAt, capturedRevision) => {
      readCount += 1;
      return applyValue(input, observedAt, capturedRevision);
    },
    applyObservation: (input, observedAt) => {
      observationCount += 1;
      const snapshot = applyValue(input, observedAt);
      return { snapshot, refreshRequired: false };
    },
    current: () => current,
    readApplications: () => readCount,
    observationApplications: () => observationCount,
  };
}

export function createTestObservation(options: Readonly<{
  readonly readNative?: (signal: AbortSignal) => Promise<AccountQuotaNativeRead>;
}> = {}) {
  let authority: ProviderCredentialAuthority | null = AUTHORITY;
  let authorityError: Error | null = null;
  const normalizers: TestNormalizer[] = [];
  let nativeReadCount = 0;
  const readNative = options.readNative ?? (async (signal: AbortSignal) => {
    nativeReadCount += 1;
    signal.throwIfAborted();
    return { kind: 'value' as const, value: validValue('native-read') };
  });
  const observation = createAccountQuotaObservation({
    connection: {
      kind: 'credential_bound' as const,
      readCredentialAuthority: () => {
        if (authorityError) throw authorityError;
        return authority;
      },
      readNative,
    },
    createNormalizer: ({ sourceId }) => {
      const normalizer = createTestNormalizer(sourceId);
      normalizers.push(normalizer);
      return normalizer;
    },
    applyObservation: (normalizer, value, observedAt) => normalizer.applyObservation(value, observedAt),
    now: () => new Date(OBSERVED_AT),
  });
  return {
    ...observation,
    normalizers,
    get nativeReadCount() { return nativeReadCount; },
    setAuthority(next: ProviderCredentialAuthority | null) { authority = next; },
    setAuthorityError(next: Error | null) { authorityError = next; },
  };
}

export function quotaQuery(
  port: AgentAccountQuotaPort,
  signal = new AbortController().signal,
): Promise<AgentAccountQuotaSnapshot> {
  if (port.kind !== 'query_and_observe' && port.kind !== 'query') {
    throw new TypeError('Test requires a query-capable account quota port.');
  }
  return Promise.resolve(port.query({ signal }));
}
