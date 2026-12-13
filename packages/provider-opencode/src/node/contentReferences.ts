// ------------------------------------------------------------------------------------------------
//                contentReferences.ts - Environment content references as OpenCode's own prompt skills and agents
// ------------------------------------------------------------------------------------------------

import type { AgentContentReferenceInputPart } from '@agen-ai/agent-protocol';

import { openCodeAgentContentId, openCodeSkillContentId } from './environment/catalogs.js';
import { parseOpenCodeAgents, parseOpenCodeSkills } from './environment/native.js';
import { nativeRecord } from './events/types.js';
import type { OpenCodeHttpClient } from './transport/client.js';
import { OpenCodeTurnError } from './turnErrors.js';

export interface OpenCodePromptReferences {
  /** `skills` in the prompt body: OpenCode loads each skill's instructions for the turn. */
  readonly skills: readonly Readonly<{ id: string }>[];
  /** `agents` in the prompt body: OpenCode's mention of each agent, by the id its task tool selects. */
  readonly agents: readonly Readonly<{ name: string }>[];
}

export type OpenCodeReferenceResolver = (references: readonly AgentContentReferenceInputPart[], signal?: AbortSignal) => Promise<OpenCodePromptReferences>;

/**
 * Each reference is matched against the skills and agents the session's OpenCode lists now, by the content id its
 * environment published; one it no longer lists is refused before anything is sent.
 */
export function createOpenCodeReferenceResolver(client: OpenCodeHttpClient): OpenCodeReferenceResolver {
  return async (references, signal) => {
    const list = async (operation: string, path: string) => nativeRecord(await client.request({ operation, method: 'GET', path, located: true,
      ...(signal ? { signal } : {}) }))?.data;
    const [skills, agents] = await Promise.all([list('skill.list', '/api/skill').then(parseOpenCodeSkills),
      list('agent.list', '/api/agent').then(parseOpenCodeAgents)]);
    const resolved = { skills: new Map<string, { id: string }>(), agents: new Map<string, { name: string }>() };
    for (const reference of references) {
      const skill = skills.find((candidate) => openCodeSkillContentId(reference.environmentId, candidate) === reference.contentId);
      const agent = skill ? undefined : agents.find((candidate) => openCodeAgentContentId(reference.environmentId, candidate) === reference.contentId);
      if (skill) resolved.skills.set(skill.id, Object.freeze({ id: skill.id }));
      else if (agent) resolved.agents.set(agent.id, Object.freeze({ name: agent.id }));
      else throw new OpenCodeTurnError('opencode_content_reference_unknown');
    }
    return Object.freeze({ skills: Object.freeze([...resolved.skills.values()]), agents: Object.freeze([...resolved.agents.values()]) });
  };
}
