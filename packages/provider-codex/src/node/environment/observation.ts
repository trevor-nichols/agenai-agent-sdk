// ------------------------------------------------------------------------------------------------
//                observation.ts - Session-scoped Codex environment observation and skill loading - Dependencies: read, snapshot
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import type {
  AgentContentReferenceInputPart,
  AgentEffectiveContentId,
  AgentEnvironmentId,
  AgentEnvironmentInvalidation,
  AgentEnvironmentSnapshot,
} from '@agen-ai/agent-protocol';
import type { AgentEnvironmentObservationPort, AgentEnvironmentObservationInput } from '@agen-ai/agent-runtime';
import type { ProviderEnvironmentSourceLease } from '@agen-ai/provider-kit/node';
import { createProviderEnvironmentObservationScopes } from '@agen-ai/provider-kit';
import { serializeBoundedCanonicalJson } from '@agen-ai/provider-kit/node';
import type { CodexAppServerClient } from '../client.js';
import type { CodexDisplay } from '../displayText.js';
import type { CodexJsonObject } from '../protocol.js';
import { CODEX_HARNESS_ENVIRONMENT } from '../../capabilities.js';
import { CodexSkillsResponseSchema, parseCodexEnvironmentResponse, type CodexNativeSkill } from './native.js';
import { readCodexNativeEnvironment } from './read.js';
import { createCodexEnvironmentSnapshot } from './snapshot.js';
import { mapCodexSkill } from './mapping.js';

/** A listed skill's standing for content references, checked again before each turn uses it. */
export interface CodexProtectedSkillLease {
  readonly generation: string;
  readonly assertCurrent: (signal: AbortSignal) => Promise<void>;
}

export interface CodexSkillLoadingAuthority {
  readonly pluginDiscoveryRoots: readonly string[];
  readonly qualify: (skill: CodexNativeSkill, signal: AbortSignal) => Promise<CodexProtectedSkillLease | null>;
}

interface ObservedSkill {
  readonly native: CodexNativeSkill;
  readonly lease: CodexProtectedSkillLease;
}

export interface CodexEnvironmentObservation {
  readonly port: AgentEnvironmentObservationPort;
  readonly assertCurrent: (signal?: AbortSignal) => void;
  readonly resolveReferences: (references: readonly AgentContentReferenceInputPart[], signal: AbortSignal) => Promise<CodexResolvedReferences>;
  readonly invalidate: () => void;
  readonly dispose: () => void;
}

export interface CodexResolvedReferences {
  readonly input: readonly (readonly CodexJsonObject[])[];
  readonly revalidate: () => Promise<void>;
}

function digest(value: unknown): string {
  return createHash('sha256').update(serializeBoundedCanonicalJson(value, { maximumBytes: 8 * 1024 * 1024, maximumDepth: 32 })).digest('hex');
}

export function createCodexEnvironmentObservation(input: {
  readonly client: CodexAppServerClient;
  readonly workingDirectory: string;
  readonly threadId: string;
  readonly source: ProviderEnvironmentSourceLease;
  readonly loading: CodexSkillLoadingAuthority;
  readonly now: () => Date;
  readonly display?: CodexDisplay;
}): CodexEnvironmentObservation {
  const scopes = createProviderEnvironmentObservationScopes<ObservedSkill>();
  let reading = false;
  let disposed = false;
  const lifetime = new AbortController();

  function assertCurrent(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (disposed || !input.source.isCurrent()) throw new Error('codex_environment_source_changed');
  }

  const invalidate = () => scopes.invalidate();

  async function readEnvironment(read: AgentEnvironmentObservationInput): Promise<AgentEnvironmentSnapshot> {
    const signal = AbortSignal.any([read.signal, lifetime.signal, input.source.signal]);
    assertCurrent(signal);
    const scope = scopes.bind(read.environmentId);
    if (reading) throw new Error('codex_environment_read_in_progress');
    reading = true;
    const startedAtInvalidation = scope.invalidation;
    try {
      const native = await readCodexNativeEnvironment({
        client: input.client, workingDirectory: input.workingDirectory, threadId: input.threadId,
        pluginDiscoveryRoots: input.loading.pluginDiscoveryRoots,
        signal, onProviderExecutionStarted: read.onProviderExecutionStarted,
      });
      const qualified = new Map<CodexNativeSkill, CodexProtectedSkillLease>();
      if (native.skills.kind === 'available') {
        for (const skill of native.skills.value.skills) {
          if (!skill.enabled) continue;
          const lease = await input.loading.qualify(skill, signal);
          if (lease) { await lease.assertCurrent(signal); qualified.set(skill, lease); }
        }
      }
      const nextFingerprint = digest({ native, generations: [...qualified].map(([skill, lease]) => [skill.path, lease.generation]) });
      const nextRevision = scope.revision + (scope.fingerprint === nextFingerprint ? 0 : 1);
      if (!Number.isSafeInteger(nextRevision)) throw new Error('codex_environment_revision_exhausted');
      const next = createCodexEnvironmentSnapshot({
        environmentId: read.environmentId, revision: nextRevision, observedAt: input.now().toISOString(), extent: 'session', native,
        invocationQualified: (skill) => qualified.has(skill),
        ...(input.display === undefined ? {} : { display: input.display }),
      });
      const nextObserved = new Map<AgentEffectiveContentId, ObservedSkill>();
      for (const [skill, lease] of qualified) {
        const content = mapCodexSkill({ environmentId: read.environmentId, revision: nextRevision, skill, invocationQualified: true });
        nextObserved.set(content.contentId, { native: skill, lease });
      }
      assertCurrent(signal);
      if (!scopes.isCurrent(scope) || startedAtInvalidation !== scope.invalidation) throw new Error('codex_environment_changed_during_read');
      scope.snapshot = next;
      scope.fingerprint = nextFingerprint;
      scope.revision = nextRevision;
      scope.observed = nextObserved;
      return next;
    } finally { reading = false; }
  }

  async function* watchEnvironment(watch: { readonly environmentId: AgentEnvironmentId; readonly signal: AbortSignal }): AsyncIterable<AgentEnvironmentInvalidation> {
    const signal = AbortSignal.any([watch.signal, lifetime.signal, input.source.signal]);
    assertCurrent(signal);
    const scope = scopes.bind(watch.environmentId);
    const subscription = input.client.subscribeEnvironmentInvalidations({ signal });
    try {
      for await (const method of subscription) {
        assertCurrent(signal);
        if (!scopes.isCurrent(scope)) throw new Error('codex_environment_scope_mismatch');
        invalidate();
        yield { environmentId: watch.environmentId, domains: method === 'skills/changed' ? ['content', 'extensions'] : ['integrations'] };
      }
    } finally { subscription.close(); }
  }

  async function resolveReferences(references: readonly AgentContentReferenceInputPart[], operationSignal: AbortSignal): Promise<CodexResolvedReferences> {
    const signal = AbortSignal.any([operationSignal, lifetime.signal, input.source.signal]);
    assertCurrent(signal);
    if (references.length > 16) throw new Error('codex_environment_reference_capacity');
    if (!references.length) return Object.freeze({ input: [], revalidate: async () => assertCurrent(signal) });
    const scope = scopes.current();
    const selected = scope?.snapshot;
    if (!scope || !selected || selected.content.kind !== 'available') throw new Error('codex_environment_selection_unavailable');
    const catalog = selected.content.catalog;
    const selectionIsCurrent = scopes.captureSelection(scope);
    const selections = references.map((reference) => {
      if (reference.environmentId !== selected.environmentId || reference.environmentRevision !== selected.revision
        || reference.contentCatalogRevision !== catalog.revision) throw new Error('codex_environment_selection_stale');
      const descriptor = catalog.content.find((content) => content.contentId === reference.contentId);
      const skill = scope.observed.get(reference.contentId);
      if (!descriptor || descriptor.revision !== reference.contentRevision || !skill) throw new Error('codex_environment_selection_stale');
      return { reference, skill };
    });
    async function revalidate(): Promise<void> {
      assertCurrent(signal);
      if (!selectionIsCurrent()) throw new Error('codex_environment_selection_changed');
      const current = parseCodexEnvironmentResponse(CodexSkillsResponseSchema, await input.client.listSkills({ cwds: [input.workingDirectory], forceReload: true, signal }));
      if (current.data.length !== 1 || current.data[0]!.cwd !== input.workingDirectory) {
        scopes.invalidate(scope);
        throw new Error('codex_environment_selection_changed');
      }
      // Discovery errors can describe an unrelated skill; the selected row and
      // its protected lease are checked independently below.
      for (const { skill } of selections) {
        const matches = current.data[0]!.skills.filter((candidate) => candidate.name === skill.native.name && candidate.path === skill.native.path && candidate.pluginId === skill.native.pluginId);
        if (matches.length !== 1 || !matches[0]!.enabled || digest(matches[0]) !== digest(skill.native)) {
          scopes.invalidate(scope);
          throw new Error('codex_environment_selection_changed');
        }
        await skill.lease.assertCurrent(signal);
      }
      assertCurrent(signal);
      if (!selectionIsCurrent()) throw new Error('codex_environment_selection_changed');
    }
    const result = selections.map(({ reference, skill }): readonly CodexJsonObject[] => Object.freeze<CodexJsonObject[]>([
      { type: 'skill', name: skill.native.name, path: skill.native.path },
      ...(reference.arguments ? [{ type: 'text', text: reference.arguments }] : []),
    ]));
    await revalidate();
    return Object.freeze({ input: Object.freeze(result), revalidate });
  }

  return Object.freeze({
    port: { kind: CODEX_HARNESS_ENVIRONMENT.observation, domains: CODEX_HARNESS_ENVIRONMENT.domains, readEnvironment, watchEnvironment } as const,
    assertCurrent, resolveReferences, invalidate,
    dispose() { disposed = true; scopes.dispose(); lifetime.abort(); },
  });
}
