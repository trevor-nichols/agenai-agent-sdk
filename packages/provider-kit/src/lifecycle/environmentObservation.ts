// ------------------------------------------------------------------------------------------------
//                environmentObservation.ts - Scope-owned native inventory and selection authority - Agent protocol
// ------------------------------------------------------------------------------------------------

import type {
  AgentEffectiveContentId,
  AgentEnvironmentId,
  AgentEnvironmentSnapshot,
} from '@agen-ai/agent-protocol';

/** Mutable native observation cache owned by one authorized environment scope. */
export interface ProviderEnvironmentObservationScope<Observed> {
  readonly environmentId: AgentEnvironmentId;
  revision: number;
  fingerprint: string | null;
  snapshot: AgentEnvironmentSnapshot | null;
  observed: Map<AgentEffectiveContentId, Observed>;
  invalidation: number;
}

/** Scope replacement retires observation authority without retiring native execution. */
export function createProviderEnvironmentObservationScopes<Observed>() {
  let current: ProviderEnvironmentObservationScope<Observed> | null = null;

  return Object.freeze({
    bind(environmentId: AgentEnvironmentId): ProviderEnvironmentObservationScope<Observed> {
      if (current?.environmentId !== environmentId) {
        current = { environmentId, revision: 0, fingerprint: null, snapshot: null,
          observed: new Map(), invalidation: 0 };
      }
      return current;
    },
    current: () => current,
    isCurrent: (scope: ProviderEnvironmentObservationScope<Observed>) => current === scope,
    invalidate(scope = current): void {
      if (!scope) return;
      if (!Number.isSafeInteger(scope.invalidation + 1)) {
        throw new Error('provider_environment_invalidation_exhausted');
      }
      scope.invalidation++;
      scope.snapshot = null;
      scope.observed.clear();
    },
    captureSelection(scope: ProviderEnvironmentObservationScope<Observed>): () => boolean {
      const { snapshot, fingerprint, invalidation } = scope;
      return () => current === scope && scope.invalidation === invalidation
        && scope.fingerprint === fingerprint && snapshot !== null
        && snapshot.content.kind === 'available' && scope.snapshot?.content.kind === 'available'
        && scope.snapshot.environmentId === snapshot.environmentId
        && scope.snapshot.revision === snapshot.revision
        && scope.snapshot.content.catalog.revision === snapshot.content.catalog.revision;
    },
    dispose(): void { current = null; },
  });
}
