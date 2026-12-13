// ------------------------------------------------------------------------------------------------
//                mapping.ts - Native command and skill descriptors
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import {
  parseAgentCommandId,
  parseAgentEffectiveContentId,
  type AgentAvailabilityFact,
  type AgentCommandDescriptor,
  type AgentEnvironmentId,
  type AgentEnvironmentSource,
  type AgentEffectiveContentDescriptor,
  type AgentQualifiedExtensionReference,
} from '@agen-ai/agent-protocol';

import { serializeBoundedCanonicalJson } from '@agen-ai/provider-kit/node';
import { displayText } from '../displayText.js';
import type {
  GrokBuildNativeCommand,
  GrokBuildNativeSkill,
} from './native.js';

const UNKNOWN_SOURCE: AgentEnvironmentSource = Object.freeze({
  scope: 'unknown',
  origin: 'unknown',
});
export const UNKNOWN_FACT: AgentAvailabilityFact = Object.freeze({ kind: 'unknown' });

export function known(value: boolean): AgentAvailabilityFact {
  return { kind: 'known', value };
}

export function assertPositiveRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new RangeError('grok_build_environment_revision_invalid');
  }
}

/**
 * Native names and paths are identity inputs only.  The resulting digest is
 * scoped to the host environment and never exposes a native path to callers.
 */
export function grokBuildEnvironmentIdentity(
  environmentId: AgentEnvironmentId,
  kind: string,
  nativeIdentity: string,
): string {
  const serialized = serializeBoundedCanonicalJson(
    [environmentId, kind, nativeIdentity],
    { maximumBytes: 64 * 1_024, maximumDepth: 8 },
  );
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

function nativeScope(scope: string | undefined): AgentEnvironmentSource {
  switch (scope) {
    case 'local': return { scope: 'workspace', origin: 'workspace' };
    case 'repo': return { scope: 'project', origin: 'workspace' };
    case 'user': return { scope: 'user', origin: 'user' };
    case 'server': return { scope: 'remote', origin: 'remote' };
    case 'bundled': return { scope: 'system', origin: 'bundled' };
    case 'plugin': return { scope: 'unknown', origin: 'plugin' };
    default: return UNKNOWN_SOURCE;
  }
}

/** Omit unsafe provider text while retaining a bounded, display-safe value. */
export function grokBuildEnvironmentText(
  value: string | null | undefined,
  maximum: number,
): string | undefined {
  return displayText(value, maximum === 200 ? 'environment.name' : 'environment.summary');
}

export function compareIds<T extends object>(left: T, right: T, key: keyof T): number {
  const leftId = String(left[key]);
  const rightId = String(right[key]);
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

export function assertUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new Error(`grok_build_native_${label}_ambiguous`);
  }
}

function commandIdentity(command: GrokBuildNativeCommand): string {
  return JSON.stringify([
    command.name,
    command._meta?.qualifiedName,
    command._meta?.path,
    command._meta?.scope,
  ]);
}

function commandSource(command: GrokBuildNativeCommand): AgentEnvironmentSource {
  return nativeScope(command._meta?.scope);
}

export function commandMatchesSkill(
  command: GrokBuildNativeCommand,
  skill: GrokBuildNativeSkill,
): boolean {
  return command.name === skill.name
    // A bare command name is not enough to associate a command with a CWD
    // skill. The qualified Grok command carries the native path and scope.
    && command._meta?.path === skill.path
    && (command._meta.scope === undefined || command._meta.scope === skill.scope
      // Grok lists a session plugin's skill command under its own scope, naming the plugin.
      || (skill.scope === 'plugin' && skill.plugin_name !== undefined && command._meta.pluginName === skill.plugin_name));
}

function skillInvocation(
  skill: GrokBuildNativeSkill,
  qualified: boolean,
): {
  readonly invocation: AgentEffectiveContentDescriptor['invocation'];
  readonly modelCallability: AgentAvailabilityFact;
} {
  const enabled = skill.enabled;
  const userInvocable = skill.user_invocable;
  const modelDisabled = skill.disable_model_invocation;

  if (enabled === false) {
    return { invocation: 'unavailable', modelCallability: known(false) };
  }
  // A listed row with no explicit enabled flag is not an effective callable
  // skill. Preserve the missing fact instead of upgrading the other flags.
  if (enabled !== true) {
    return {
      invocation: 'unknown',
      modelCallability: modelDisabled === true ? known(false) : UNKNOWN_FACT,
    };
  }
  if (qualified && enabled === true && userInvocable === true && modelDisabled === true) {
    return { invocation: 'user_only', modelCallability: known(false) };
  }
  if (userInvocable === false && modelDisabled === true) {
    return { invocation: 'unavailable', modelCallability: known(false) };
  }
  return {
    invocation: 'unknown',
    modelCallability: modelDisabled === true ? known(false) : UNKNOWN_FACT,
  };
}

export function grokBuildSkillId(environmentId: AgentEnvironmentId, skill: GrokBuildNativeSkill) {
  return parseAgentEffectiveContentId(grokBuildEnvironmentIdentity(environmentId, 'skill',
    JSON.stringify([skill.scope, skill.path, skill.name, skill.plugin_name])));
}

export function mapGrokBuildSkill(input: {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly skill: GrokBuildNativeSkill;
  readonly command?: GrokBuildNativeCommand;
  readonly invocationQualified?: boolean;
  readonly extension?: AgentQualifiedExtensionReference;
}): AgentEffectiveContentDescriptor {
  assertPositiveRevision(input.revision);
  const qualified = input.invocationQualified === true
    && input.command !== undefined
    && commandMatchesSkill(input.command, input.skill);
  const posture = skillInvocation(input.skill, qualified);
  const summary = grokBuildEnvironmentText(input.skill.description, 2_000);
  const descriptor: AgentEffectiveContentDescriptor = {
    contentId: grokBuildSkillId(input.environmentId, input.skill),
    revision: input.revision,
    kind: 'skill',
    name: grokBuildEnvironmentText(input.skill.name, 200) ?? 'Skill',
    ...(summary ? { summary } : {}),
    source: nativeScope(input.skill.scope),
    registration: known(true),
    enablement: input.skill.enabled === undefined ? UNKNOWN_FACT : known(input.skill.enabled),
    invocation: posture.invocation,
    modelCallability: posture.modelCallability,
    ...(input.extension ? { extension: input.extension } : {}),
  };
  return descriptor;
}

export function mapGrokBuildCommand(input: {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly command: GrokBuildNativeCommand;
}): AgentCommandDescriptor {
  assertPositiveRevision(input.revision);
  const summary = grokBuildEnvironmentText(input.command.description, 2_000);
  return {
    commandId: parseAgentCommandId(grokBuildEnvironmentIdentity(
      input.environmentId,
      'command',
      commandIdentity(input.command),
    )),
    revision: input.revision,
    name: grokBuildEnvironmentText(input.command.name, 200) ?? 'Command',
    ...(summary ? { summary } : {}),
    source: commandSource(input.command),
    // Native advertisement is not a host operation grant or an automatic
    // slash execution permission.
    availability: known(true),
  };
}
