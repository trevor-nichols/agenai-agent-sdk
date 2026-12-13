// ------------------------------------------------------------------------------------------------
//                state.ts - What Claude Code last reported about the session (init and status frames)
// ------------------------------------------------------------------------------------------------

import { isAbsolute } from 'node:path';

import { nativeArray, nativeRecord, nativeString, nativeStrings, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeInitialization } from './native.js';

export interface ClaudeCodeSessionState {
  sessionId: string;
  claudeCodeVersion?: string;
  model?: string;
  permissionMode?: string;
  /** The mode a fresh session's first report named, before any change: Claude's own default. */
  initialPermissionMode?: string;
  /** The mode Claude left when it entered plan mode, which its plan dialog offers to resume. */
  modeBeforePlan?: string;
  effort?: string | null;
  apiKeySource?: string;
  capabilities: ReadonlySet<string>;
  mcpServers: ReadonlySet<string>;
  tools: readonly string[];
  skills: readonly string[];
  plugins: readonly string[];
  /** Each plugin's root by name, as Claude's init reports it (for its MCP definitions). */
  pluginPaths: ReadonlyMap<string, string>;
  agents: readonly string[];
  slashCommands: readonly string[];
}

export function createClaudeCodeSessionState(sessionId: string, initialization: ClaudeCodeInitialization, fresh: boolean): ClaudeCodeSessionState {
  return {
    sessionId,
    ...(initialization.claudeCodeVersion ? { claudeCodeVersion: initialization.claudeCodeVersion } : {}),
    ...(initialization.permissionMode ? { permissionMode: initialization.permissionMode } : {}),
    ...(fresh && initialization.permissionMode ? { initialPermissionMode: initialization.permissionMode } : {}),
    capabilities: initialization.capabilities,
    mcpServers: new Set(),
    tools: [], skills: [], plugins: [], pluginPaths: new Map(), agents: [], slashCommands: [],
  };
}

/** Claude's mode changed, as the session's mode controller knows it (modes.ts). */
export function setClaudeCodePermissionMode(state: ClaudeCodeSessionState, mode: string): void {
  if (mode === 'plan' && state.permissionMode !== 'plan') state.modeBeforePlan = state.permissionMode;
  state.permissionMode = mode;
}

export function observeClaudeCodeInit(state: ClaudeCodeSessionState, message: NativeRecord): void {
  const version = nativeString(message.claude_code_version);
  if (version) state.claudeCodeVersion = version;
  const model = nativeString(message.model);
  if (model) state.model = model;
  if (Object.hasOwn(message, 'effort')) state.effort = nativeString(message.effort) ?? null;
  const source = nativeString(message.apiKeySource);
  if (source) state.apiKeySource = source;
  if (Array.isArray(message.capabilities)) state.capabilities = new Set(nativeStrings(message.capabilities));
  state.mcpServers = new Set(nativeArray(message.mcp_servers).map((entry) => nativeString(nativeRecord(entry).name))
    .filter((name): name is string => !!name));
  state.tools = nativeStrings(message.tools);
  state.skills = nativeStrings(message.skills);
  state.agents = nativeStrings(message.agents);
  state.slashCommands = nativeStrings(message.slash_commands);
  state.plugins = nativeArray(message.plugins).map((entry) => nativeString(nativeRecord(entry).name))
    .filter((name): name is string => !!name);
  // A built-in plugin's path (`builtin:<name>`) is no directory: it is never read, least of all from the provider's own directory.
  state.pluginPaths = new Map(nativeArray(message.plugins).map(nativeRecord).flatMap((entry) => {
    const [name, path, source] = [nativeString(entry.name), nativeString(entry.path), nativeString(entry.source) ?? ''];
    const builtin = source === 'builtin' || source.endsWith('@builtin') || path?.startsWith('builtin:');
    return name && path && isAbsolute(path) && !builtin ? [[name, path] as const] : [];
  }));
}

/** Ingress uses the lifecycle frame directly for steering and turn attribution. */
export function observeClaudeCodeLifecycle(_state: ClaudeCodeSessionState, message: NativeRecord): string | undefined {
  const uuid = nativeString(message.command_uuid);
  const phase = nativeString(message.state);
  if (!uuid || !phase) return undefined;
  return uuid;
}
