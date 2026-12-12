// ------------------------------------------------------------------------------------------------
//                skillRoots.ts - Application skill directories added through Codex's own extra roots
// ------------------------------------------------------------------------------------------------

import type { AgentProviderSessionContext } from '@agen-ai/agent-runtime';

import { callCodexApplication } from '../applicationCallbacks.js';
import type { CodexProviderOptions } from '../options.js';
import type { CodexAppServerClient } from '../client.js';
import { codexObject } from '../nativeTolerance.js';
import { CodexSkillsResponseSchema, parseCodexEnvironmentResponse, type CodexNativeSkill } from './native.js';
import type { CodexSkillLoadingAuthority } from './observation.js';

export type CodexPreparedSkillLoading =
  | Readonly<{ kind: 'empty' }>
  | Readonly<{
      kind: 'roots';
      initialize: (client: CodexAppServerClient, signal: AbortSignal) => Promise<void>;
      authority: CodexSkillLoadingAuthority;
      dispose: () => Promise<void>;
    }>;

/** Every skill Codex lists as enabled is its own; references to it are checked again before each turn. */
export const CODEX_NATIVE_SKILL_AUTHORITY: CodexSkillLoadingAuthority = Object.freeze({
  pluginDiscoveryRoots: Object.freeze([]),
  async qualify(skill: CodexNativeSkill) {
    return skill.enabled ? Object.freeze({ generation: 'native', assertCurrent: async () => undefined }) : null;
  },
});

/** Codex loads the roots itself through `skills/extraRoots/set`, confirmed by `skills/list` before the first turn. */
export async function prepareCodexSkillRoots(
  context: AgentProviderSessionContext,
  additionalSkillRoots: CodexProviderOptions['additionalSkillRoots'],
): Promise<CodexPreparedSkillLoading> {
  if (!additionalSkillRoots) return { kind: 'empty' };
  const signal = context.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const roots = [...await callCodexApplication(() => additionalSkillRoots({
    sessionId: context.sessionId, workingDirectory: context.workingDirectory, signal,
  }))];
  signal.throwIfAborted();
  if (roots.length === 0) return { kind: 'empty' };
  return Object.freeze({
    kind: 'roots',
    authority: CODEX_NATIVE_SKILL_AUTHORITY,
    async initialize(client, initializeSignal) {
      const result = await client.setSkillExtraRoots({
        extraRoots: roots, signal: initializeSignal, onProviderExecutionStarted: () => undefined,
      });
      if (codexObject(result) === undefined) {
        throw new Error('codex_skill_roots_response_invalid');
      }
      const observed = parseCodexEnvironmentResponse(CodexSkillsResponseSchema, await client.listSkills({
        cwds: [context.workingDirectory], forceReload: true, signal: initializeSignal,
      }));
      if (observed.data.length !== 1 || observed.data[0]!.cwd !== context.workingDirectory) {
        throw new Error('codex_skill_roots_observation_invalid');
      }
    },
    dispose: async () => undefined,
  });
}
