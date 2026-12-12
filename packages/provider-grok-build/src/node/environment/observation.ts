// ------------------------------------------------------------------------------------------------
//                observation.ts - Session environment observations and exact content-reference resolution
// ------------------------------------------------------------------------------------------------

import type {
  AgentContentReferenceInputPart,
  AgentEffectiveContentId,
  AgentEnvironmentSnapshot,
} from '@agen-ai/agent-protocol';
import type { AgentEnvironmentObservationInput, AgentEnvironmentObservationPort } from '@agen-ai/agent-runtime';
import { environmentObservationDigest } from '@agen-ai/provider-kit/node';
import type { ProviderEnvironmentSourceLease } from '@agen-ai/provider-kit/node';
import { createProviderEnvironmentObservationScopes } from '@agen-ai/provider-kit';
import { createProviderEnvironmentReadOwner } from '@agen-ai/provider-kit';
import type { GrokBuildEnvironmentTransport } from './read.js';
import { GROK_BUILD_ENVIRONMENT_CAPABILITY } from '../../harnessProfile.js';
import { grokBuildSkillId } from './mapping.js';
import { parseGrokBuildNativeSkills, type GrokBuildNativeCommand, type GrokBuildNativeSkill } from './native.js';
import { readGrokBuildNativeEnvironment } from './read.js';
import { createGrokBuildEnvironmentSnapshot, grokBuildEnvironmentSemanticFingerprint, reviseGrokBuildEnvironmentSnapshot } from './snapshot.js';

interface ObservedSkill {
  readonly command: GrokBuildNativeCommand;
  readonly skill: GrokBuildNativeSkill;
}

export interface GrokBuildResolvedReferences {
  readonly nativeCommand: Readonly<{ name: string; arguments: string }> | null;
  readonly revalidate: () => Promise<void>;
}

export interface GrokBuildEnvironmentObservation {
  readonly port: Extract<AgentEnvironmentObservationPort, { readonly kind: 'read' }>;
  readonly assertCurrent: (signal?: AbortSignal) => void;
  readonly resolveReferences: (references: readonly AgentContentReferenceInputPart[], signal: AbortSignal) => Promise<GrokBuildResolvedReferences>;
  readonly invalidate: () => void;
  /** Joins every native request before releasing its transport. */
  readonly drain: () => Promise<void>;
  readonly dispose: () => void;
}

export function createGrokBuildEnvironmentObservation(input: {
  readonly transport: GrokBuildEnvironmentTransport;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly commands: () => readonly GrokBuildNativeCommand[] | null;
  readonly extent?: 'session' | 'workspace_discovery';
  readonly source: ProviderEnvironmentSourceLease;
  readonly onDeadline: (error: Error) => void;
  readonly now?: () => Date;
  readonly deadlineMs?: number;
}): GrokBuildEnvironmentObservation {
  const scopes = createProviderEnvironmentObservationScopes<ObservedSkill>();
  let disposed = false;
  const lifetime = new AbortController();
  const reads = createProviderEnvironmentReadOwner(input);

  function assertCurrent(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (disposed || !input.source.isCurrent()) throw new Error('grok_build_environment_source_changed');
  }

  const invalidate = () => scopes.invalidate();

  function readEnvironment(read: AgentEnvironmentObservationInput): Promise<AgentEnvironmentSnapshot> {
    const signal = AbortSignal.any([read.signal, lifetime.signal, input.source.signal]);
    assertCurrent(signal);
    const scope = scopes.bind(read.environmentId);
    const startedAt = scope.invalidation;
    return reads.run(async (operationSignal) => {
      const listed = await readGrokBuildNativeEnvironment({
        transport: input.transport, cwd: input.workspaceRoot, sessionId: input.sessionId, acceptEmptySkills: true, signal: operationSignal,
        ...(read.onProviderExecutionStarted ? { onProviderExecutionStarted: read.onProviderExecutionStarted } : {}),
      });
      const commands = input.commands();
      const native = listed;
      const commandFingerprint = environmentObservationDigest(commands);
      const qualified = new Map<string, ObservedSkill>();
      if (commands && native.skills.kind === 'available') {
        for (const command of commands) {
          const skill = native.skills.value.find((value) => value.name === command.name);
          if (!skill) continue;
          if (command._meta?.path === skill.path && command._meta.qualifiedName) {
            qualified.set(command.name, { skill, command });
          }
        }
      }
      const observedAt = (input.now ?? (() => new Date()))().toISOString();
      const provisional = createGrokBuildEnvironmentSnapshot({
        environmentId: read.environmentId, revision: 1, observedAt,
        extent: input.extent ?? 'session', native, commands, invocationQualified: (skill, command) => qualified.get(skill.name)?.command === command,
      });
      // A fixed provisional revision keeps observation time and revision
      // counters from causing spurious semantic changes.
      const nextFingerprint = grokBuildEnvironmentSemanticFingerprint(provisional);
      const nextRevision = scope.revision + (scope.fingerprint === nextFingerprint ? 0 : 1);
      if (!Number.isSafeInteger(nextRevision)) throw new Error('grok_build_environment_revision_exhausted');
      const next = reviseGrokBuildEnvironmentSnapshot(provisional, nextRevision);
      const nextObserved = new Map<AgentEffectiveContentId, ObservedSkill>();
      if (next.content.kind === 'available') {
        for (const value of qualified.values()) {
          const contentId = grokBuildSkillId(read.environmentId, value.skill);
          if (next.content.catalog.content.some((item) => item.contentId === contentId && item.invocation === 'user_only')) {
            nextObserved.set(contentId, value);
          }
        }
      }
      assertCurrent(operationSignal);
      if (!scopes.isCurrent(scope) || startedAt !== scope.invalidation || commandFingerprint !== environmentObservationDigest(input.commands())) {
        throw new Error('grok_build_environment_changed_during_read');
      }
      scope.snapshot = next;
      scope.fingerprint = nextFingerprint;
      scope.revision = nextRevision;
      scope.observed = nextObserved;
      return next;
    }, signal);
  }

  async function resolveReferences(references: readonly AgentContentReferenceInputPart[], caller: AbortSignal): Promise<GrokBuildResolvedReferences> {
    const signal = AbortSignal.any([caller, lifetime.signal, input.source.signal]);
    assertCurrent(signal);
    if (input.extent === 'workspace_discovery') throw new Error('grok_build_environment_discovery_has_no_invocation_authority');
    if (references.length > 1) throw new Error('grok_build_environment_reference_capacity');
    if (references.some((reference) => typeof reference.arguments !== 'undefined'
      && (typeof reference.arguments !== 'string'
        || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}@`$]/u.test(reference.arguments)))) {
      throw new Error('grok_build_content_reference_arguments_invalid');
    }
    if (!references.length) return Object.freeze({ nativeCommand: null, revalidate: async () => assertCurrent(signal) });
    const scope = scopes.current();
    const selected = scope?.snapshot;
    const reference = references[0]!;
    if (!scope || !selected || selected.content.kind !== 'available') throw new Error('grok_build_environment_selection_unavailable');
    const catalog = selected.content.catalog;
    const descriptor = catalog.content.find((value) => value.contentId === reference.contentId);
    const skill = scope.observed.get(reference.contentId);
    if (reference.environmentId !== selected.environmentId || reference.environmentRevision !== selected.revision
      || reference.contentCatalogRevision !== catalog.revision || descriptor?.revision !== reference.contentRevision || !skill) {
      throw new Error('grok_build_environment_selection_stale');
    }
    const selectionIsCurrent = scopes.captureSelection(scope);
    const assertSelection = (operationSignal: AbortSignal): void => {
      assertCurrent(operationSignal);
      if (!selectionIsCurrent()) throw new Error('grok_build_environment_selection_changed');
    };
    const revalidate = () => reads.runWhenIdle(async (operationSignal) => {
      assertSelection(operationSignal);
      const skills = parseGrokBuildNativeSkills(await input.transport.listSkills({ cwd: input.workspaceRoot, signal: operationSignal }))
        .filter((value) => value.name === skill.skill.name);
      operationSignal.throwIfAborted();
      const commands = input.commands()?.filter((value) => value.name === skill.command.name) ?? [];
      if (skills.length !== 1 || commands.length !== 1
        || environmentObservationDigest(skills[0]) !== environmentObservationDigest(skill.skill)
        || environmentObservationDigest(commands[0]) !== environmentObservationDigest(skill.command)) {
        scopes.invalidate(scope);
        throw new Error('grok_build_environment_selection_changed');
      }
      assertSelection(operationSignal);
      const latestCommands = input.commands()?.filter((value) => value.name === skill.command.name) ?? [];
      if (latestCommands.length !== 1 || environmentObservationDigest(latestCommands[0]) !== environmentObservationDigest(skill.command)) {
        scopes.invalidate(scope);
        throw new Error('grok_build_environment_selection_changed');
      }
    }, signal);
    await revalidate();
    return Object.freeze({
      nativeCommand: Object.freeze({ name: skill.command._meta!.qualifiedName!, arguments: reference.arguments ?? '' }),
      revalidate,
    });
  }

  return Object.freeze({
    port: { ...GROK_BUILD_ENVIRONMENT_CAPABILITY, readEnvironment } as const,
    assertCurrent, resolveReferences, invalidate,
    drain: () => reads.drain(),
    dispose() { disposed = true; scopes.dispose(); lifetime.abort(); reads.dispose(); },
  });
}
