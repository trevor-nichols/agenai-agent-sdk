// ------------------------------------------------------------------------------------------------
//                native.ts - Bounded readers for OpenCode's skill, agent, command and MCP inventories
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';

import { serializeBoundedCanonicalJson } from '@agen-ai/provider-kit/node';

import { openCodeRawString } from '../raw.js';
import { OPENCODE_AGENT_MODE } from '../tolerance.js';

const Identity = openCodeRawString(z.string().min(1).max(4096));
const Text = openCodeRawString(z.string().max(32768));
const Skill = z.object({ id: Identity, name: Identity, description: Text.optional(), path: Identity }).strip().readonly();
const Command = z.object({ name: Identity, description: Text.optional() }).strip().readonly();
/** A mode the provider does not know is the protocol's `unknown`; it never makes the agent list unavailable. */
const Agent = z.object({ id: Identity, name: Identity, description: Text.optional(),
  mode: z.unknown().transform(OPENCODE_AGENT_MODE.read), hidden: z.boolean().optional() }).strip().readonly();
const Mcp = z.object({ name: Identity, status: z.object({ status: z.string().max(64) }).strip().readonly() }).strip().readonly();

export type OpenCodeObservedSkill = z.infer<typeof Skill>;
export type OpenCodeObservedCommand = z.infer<typeof Command>;
export type OpenCodeObservedAgent = z.infer<typeof Agent>;
export type OpenCodeObservedMcp = z.infer<typeof Mcp>;

function parse<T>(input: unknown, schema: { parse: (value: unknown) => readonly T[] }, key: (value: T) => string): readonly T[] {
  serializeBoundedCanonicalJson(input, { maximumBytes: 2 * 1024 * 1024, maximumDepth: 32 });
  const result = schema.parse(input);
  if (new Set(result.map(key)).size !== result.length) throw new TypeError('opencode_environment_identity_ambiguous');
  return result;
}

export function parseOpenCodeSkills(input: unknown) {
  return parse(input, z.array(Skill).max(1024).readonly(), (value) => value.id);
}
export function parseOpenCodeCommands(input: unknown) {
  return parse(input, z.array(Command).max(1024).readonly(), (value) => value.name);
}
export function parseOpenCodeAgents(input: unknown) {
  return parse(input, z.array(Agent).max(1024).readonly(), (value) => value.id);
}
export function parseOpenCodeMcp(input: unknown) {
  return parse(input, z.array(Mcp).max(128).readonly(), (value) => value.name);
}
