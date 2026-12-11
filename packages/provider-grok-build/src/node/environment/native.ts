// ------------------------------------------------------------------------------------------------
//                native.ts - Bounded Grok Build environment observations
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';

import { serializeBoundedCanonicalJson } from '@agen-ai/provider-kit/node';

/**
 * The Grok Build discovery methods are provider-native control methods.  The
 * response is bounded before any projection so an unknown field cannot evade
 * the byte/depth budget merely because this adapter does not retain it.
 */
const GROK_BUILD_NATIVE_OBSERVATION_MAX_BYTES = 2 * 1_024 * 1_024;
const GROK_BUILD_NATIVE_OBSERVATION_MAX_DEPTH = 32;
const GROK_BUILD_NATIVE_SKILLS_MAX_LENGTH = 1_024;
const GROK_BUILD_NATIVE_COMMANDS_MAX_LENGTH = 1_024;
const GROK_BUILD_NATIVE_PLUGINS_MAX_LENGTH = 128;
const GROK_BUILD_NATIVE_MCP_SERVERS_MAX_LENGTH = 128;
const GROK_BUILD_NATIVE_COMPONENT_NAMES_MAX_LENGTH = 1_024;
const GROK_BUILD_NATIVE_MCP_TOOLS_MAX_LENGTH = 128;

const NativeIdentity = z.string().min(1).max(4_096);
const NativeText = z.string().max(32_768);
const NativePath = z.string().min(1).max(4_096);

export type GrokBuildNativeParseReason = 'native_ambiguity' | 'capacity_exceeded';

/** A parser error with a stable reason for the per-domain reader. */
export class GrokBuildNativeParseError extends Error {
  constructor(
    readonly reason: GrokBuildNativeParseReason,
    label: string,
  ) {
    super(`${reason}:${label}`);
    this.name = 'GrokBuildNativeParseError';
  }
}

/**
 * A native skill row.  `path`, `scope`, and plugin identity fields are kept in
 * this provider-private type for the loading authority; snapshot mapping must
 * never copy them into member-safe descriptors.
 *
 * Grok serializes these fields with their snake_case spellings.  Optional
 * boolean flags remain optional: a missing flag is not a native assertion of
 * either value.
 */
const GrokBuildNativeSkillSchema = z.object({
  name: NativeIdentity,
  description: NativeText,
  path: NativePath,
  scope: NativeIdentity,
  has_user_specified_description: z.boolean().optional(),
  user_invocable: z.boolean().optional(),
  disable_model_invocation: z.boolean().optional(),
  enabled: z.boolean().optional(),
  // These source-backed fields are private identity hints for an approved
  // plugin loading path.  They are deliberately absent from snapshots.
  plugin_name: NativeIdentity.optional(),
  plugin_version: NativeText.optional(),
  plugin_root: NativePath.optional(),
}).strip().readonly();
export type GrokBuildNativeSkill = z.infer<typeof GrokBuildNativeSkillSchema>;

const PluginScopeSchema = z.enum(['cli', 'project', 'user', 'config']);
const PluginHookStatusSchema = z.enum(['active', 'active_inline', 'blocked', 'none']);
const PluginMcpStatusSchema = z.enum(['active', 'active_inline', 'blocked', 'none']);

/**
 * The retained plugin fields mirror `xai-hooks-plugins-types::PluginInfo`.
 * Root and the stable id are provider-private; component counts/names are
 * retained because they are explicit native contributions, while arbitrary
 * manifest, marketplace, origin, conflict, and configuration data is
 * stripped.
 */
const GrokBuildNativePluginSchema = z.object({
  name: NativeIdentity,
  id: NativeIdentity,
  root: NativePath,
  scope: PluginScopeSchema,
  trusted: z.boolean(),
  enabled: z.boolean(),
  // A plugin without a manifest, such as an approved session plugin, lists both as null.
  version: NativeText.nullish(),
  description: NativeText.nullish(),
  skillCount: z.number().int().nonnegative().max(GROK_BUILD_NATIVE_COMPONENT_NAMES_MAX_LENGTH),
  skillNames: z.array(NativeIdentity)
    .max(GROK_BUILD_NATIVE_COMPONENT_NAMES_MAX_LENGTH)
    .readonly()
    .optional(),
  agentCount: z.number().int().nonnegative().max(GROK_BUILD_NATIVE_COMPONENT_NAMES_MAX_LENGTH),
  agentNames: z.array(NativeIdentity)
    .max(GROK_BUILD_NATIVE_COMPONENT_NAMES_MAX_LENGTH)
    .readonly()
    .optional(),
  hookStatus: PluginHookStatusSchema,
  hookCount: z.number().int().nonnegative().max(GROK_BUILD_NATIVE_COMPONENT_NAMES_MAX_LENGTH),
  mcpServerCount: z.number().int().nonnegative().max(GROK_BUILD_NATIVE_COMPONENT_NAMES_MAX_LENGTH),
  mcpStatus: PluginMcpStatusSchema,
  marketplaceSource: NativeText.optional(),
}).strip().readonly();
export type GrokBuildNativePlugin = z.infer<typeof GrokBuildNativePluginSchema>;

const McpSourceSchema = z.enum(['managed', 'local']);
const McpStatusSchema = z.enum(['ready', 'initializing', 'unavailable']);

const GrokBuildNativeMcpToolSchema = z.object({
  name: NativeIdentity,
  description: NativeText.optional(),
}).strip().readonly();

const GrokBuildNativeMcpServerSchema = z.object({
  name: NativeIdentity,
  source: McpSourceSchema,
  enabled: z.boolean(),
  status: McpStatusSchema.optional(),
  toolCount: z.number().int().nonnegative().max(GROK_BUILD_NATIVE_COMPONENT_NAMES_MAX_LENGTH),
  tools: z.array(GrokBuildNativeMcpToolSchema)
    .max(GROK_BUILD_NATIVE_MCP_TOOLS_MAX_LENGTH)
    .readonly()
    .optional(),
}).strip().readonly();
export type GrokBuildNativeMcpServer = z.infer<typeof GrokBuildNativeMcpServerSchema>;

/**
 * ACP's `AvailableCommandInput` currently has one unstructured form.  Grok's
 * observed skill commands use `null`, while built-in commands may omit input
 * or provide `{hint}`.  The nested `_meta` is intentionally not projected.
 */
const GrokBuildNativeCommandInputSchema = z.union([
  z.null(),
  z.object({ hint: NativeText }).strip().readonly(),
]);

const GrokBuildNativeCommandMetaSchema = z.object({
  scope: NativeIdentity.optional(),
  path: NativePath.optional(),
  bareName: NativeIdentity.optional(),
  qualifiedName: NativeIdentity.optional(),
  pluginName: NativeIdentity.optional(),
}).strip().readonly();

const GrokBuildNativeCommandSchema = z.object({
  name: NativeIdentity,
  description: NativeText,
  input: GrokBuildNativeCommandInputSchema.optional(),
  _meta: z.union([GrokBuildNativeCommandMetaSchema, z.null()]).optional(),
}).strip().readonly();
export type GrokBuildNativeCommand = z.infer<typeof GrokBuildNativeCommandSchema>;

type ParseSchema<Output> = { readonly parse: (input: unknown) => Output };

function parseBounded<Output>(schema: ParseSchema<Output>, input: unknown): Output {
  serializeBoundedCanonicalJson(input, {
    maximumBytes: GROK_BUILD_NATIVE_OBSERVATION_MAX_BYTES,
    maximumDepth: GROK_BUILD_NATIVE_OBSERVATION_MAX_DEPTH,
  });
  return schema.parse(input);
}

function assertUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new GrokBuildNativeParseError('native_ambiguity', label);
  }
}

function assertUniqueSkillIdentities(skills: readonly GrokBuildNativeSkill[]): void {
  assertUnique(
    skills.map((skill) => `${skill.scope}\u0000${skill.path}\u0000${skill.name}`),
    'skills',
  );
}

function assertUniquePlugins(plugins: readonly GrokBuildNativePlugin[]): void {
  assertUnique(plugins.map((plugin) => plugin.id), 'plugins');
  for (const plugin of plugins) {
    if (plugin.skillNames !== undefined) assertUnique(plugin.skillNames, `${plugin.id}_skills`);
    if (plugin.agentNames !== undefined) assertUnique(plugin.agentNames, `${plugin.id}_agents`);
  }
}

function assertUniqueMcpServers(servers: readonly GrokBuildNativeMcpServer[]): void {
  assertUnique(servers.map((server) => server.name), 'mcp_servers');
  for (const server of servers) {
    assertUnique((server.tools ?? []).map((tool) => tool.name), `${server.name}_tools`);
  }
}

function assertUniqueCommands(commands: readonly GrokBuildNativeCommand[]): void {
  // `name` is the native dispatch key.  A qualified name in _meta does not
  // make two same-key commands safe to retain as a single catalog row.
  assertUnique(commands.map((command) => command.name), 'commands');
}

const GrokBuildNativeSkillsEnvelopeSchema = z.object({
  result: z.object({
    skills: z.array(GrokBuildNativeSkillSchema).max(GROK_BUILD_NATIVE_SKILLS_MAX_LENGTH).readonly(),
  }).strip(),
}).strip();

const GrokBuildNativePluginsEnvelopeSchema = z.object({
  result: z.object({
    plugins: z.array(GrokBuildNativePluginSchema).max(GROK_BUILD_NATIVE_PLUGINS_MAX_LENGTH).readonly(),
  }).strip(),
}).strip();

const GrokBuildNativeMcpServersEnvelopeSchema = z.object({
  result: z.object({
    servers: z.array(GrokBuildNativeMcpServerSchema).max(GROK_BUILD_NATIVE_MCP_SERVERS_MAX_LENGTH).readonly(),
  }).strip(),
}).strip();

const GrokBuildNativeCommandsSchema = z.array(GrokBuildNativeCommandSchema)
  .max(GROK_BUILD_NATIVE_COMMANDS_MAX_LENGTH)
  .readonly();

/** Parse the exact `_x.ai/skills/list` `{result:{skills}}` response. */
export function parseGrokBuildNativeSkills(input: unknown): readonly GrokBuildNativeSkill[] {
  const parsed = parseBounded(GrokBuildNativeSkillsEnvelopeSchema, input).result.skills;
  assertUniqueSkillIdentities(parsed);
  return parsed;
}

/** Parse the exact `_x.ai/plugins/list` `{result:{plugins}}` response. */
export function parseGrokBuildNativePlugins(input: unknown): readonly GrokBuildNativePlugin[] {
  const parsed = parseBounded(GrokBuildNativePluginsEnvelopeSchema, input).result.plugins;
  assertUniquePlugins(parsed);
  return parsed;
}

/** Parse the exact `_x.ai/mcp/list` `{result:{servers}}` response. */
export function parseGrokBuildNativeMcpServers(input: unknown): readonly GrokBuildNativeMcpServer[] {
  const parsed = parseBounded(GrokBuildNativeMcpServersEnvelopeSchema, input).result.servers;
  assertUniqueMcpServers(parsed);
  return parsed;
}

/** Parse one ACP `available_commands_update` array. */
export function parseGrokBuildNativeCommands(input: unknown): readonly GrokBuildNativeCommand[] {
  const parsed = parseBounded(GrokBuildNativeCommandsSchema, input);
  assertUniqueCommands(parsed);
  return parsed;
}
