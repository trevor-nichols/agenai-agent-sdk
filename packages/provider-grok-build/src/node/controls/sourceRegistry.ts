// ------------------------------------------------------------------------------------------------
//                sourceRegistry.ts - Check scoped Grok extension lists without claiming execution
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AcpClient, AcpRequestOptions } from '@agen-ai/acp-transport';
import { ControlError } from '@agen-ai/provider-kit';
import { serializeBoundedCanonicalJson } from '@agen-ai/provider-kit/node';
import { grokBuildSourceLists } from '../../controlTypes.js';
import { parseGrokBuildNativePlugins, parseGrokBuildNativeSkills } from '../environment/native.js';
import { recordGrokBuildValue as record } from '../nativeShape.js';
import { sourceRoot, type GrokBuildSources } from './nativeSources.js';
import { completeInventory, everySessionHeader, matchesSessionClaims } from './sessionClaims.js';

function matches(ok: unknown): asserts ok {
  if (!ok) throw new Error();
}

function empty(value: unknown) {
  return value === undefined || (Array.isArray(value) && !value.length);
}

function exactRows(value: unknown, expected: number) {
  matches(Array.isArray(value) && value.length === expected);
  return value.map(record);
}

function verifyPlugin(value: unknown, root: string, plugin: GrokBuildSources['plugin']) {
  const rows = parseGrokBuildNativePlugins(value);
  const [row] = exactRows(record(record(value).result).plugins, plugin ? 1 : 0);
  if (!plugin) return;
  const path = join(root, plugin.name);
  const id = 'config/' + createHash('sha256').update(path).digest('hex').slice(0, 8) + '/' + plugin.name;
  const item = rows[0];
  matches(item && item.id === id && item.root === path && item.name === plugin.name && item.scope === 'config'
    && item.enabled && item.trusted && !item.marketplaceSource && !row?.conflict
    && record(row?.origin).type === 'config_path'
    && item.skillCount === plugin.skills.length && item.agentCount === plugin.agents.length
    && item.hookCount === 0 && item.hookStatus === 'none' && item.mcpServerCount === 0 && item.mcpStatus === 'none'
    && isDeepStrictEqual([...(item.skillNames ?? [])].sort(), plugin.skills.map(source => source.name).sort())
    && isDeepStrictEqual([...(item.agentNames ?? [])].sort(), plugin.agents.map(source => source.name).sort()));
}

function verifySkills(value: unknown, root: string, plugin: GrokBuildSources['plugin']) {
  const rows = parseGrokBuildNativeSkills(value);
  matches(empty(record(record(value).result).scanErrors) && rows.length === (plugin?.skills.length ?? 0));
  if (!plugin) return;
  const path = join(root, plugin.name);
  for (const { name } of plugin.skills) {
    const skill = rows.find(row => row.name === name);
    matches(skill?.enabled === true && skill.scope === 'plugin' && skill.plugin_root === path
      && skill.plugin_name === plugin.name && skill.path === join(path, 'skills', name, 'SKILL.md'));
  }
}

function verifyHooks(value: unknown, root: string, grokHome: string, hook: GrokBuildSources['postToolUse']) {
  const result = record(record(value).result);
  matches(empty(result.loadErrors));
  const [row] = exactRows(result.hooks, hook ? 1 : 0);
  if (hook) matches(result.projectTrusted === true && row?.sourceDir === grokHome
    && row.name === 'user:post_tool_use[0].hooks[0]' && row.event === 'post_tool_use' && row.handlerType === 'command'
    && row.command === join(root, hook.name) && row.matcher === null && row.url === null
    && row.disabled === false && row.pinned === false);
}

function verifyServer(value: unknown, root: string, stdio: GrokBuildSources['stdio']) {
  const result = record(record(value).result);
  matches(result.sessionMcpResolved === true);
  const [row] = exactRows(result.servers, stdio ? 1 : 0);
  if (!stdio) return;
  const state = record(row?.session);
  matches(row?.name === stdio.name && row.source === 'local' && row.type === 'stdio'
    && row.command === join(root, stdio.name) && empty(row.args) && empty(row.env)
    && row.setup === undefined && row.setupValues === undefined
    && state.enabled === true && state.status === 'ready' && state.blockedReason === undefined
    && !state.setupRequired && !state.authRequired);
}

/** Skills are cwd-scoped. The other three methods take the verified native session ID. */
export function bindSourceRegistry(sources: GrokBuildSources, home: string, cwd: string, grokHome: string) {
  const root = sourceRoot(home);
  return async (
    client: AcpClient, sessionId: string, options: AcpRequestOptions, phase: 'discover' | 'open' | 'send',
    checkSession: (value: unknown, method: string) => void,
  ) => {
    async function read(domain: keyof typeof grokBuildSourceLists) {
      const params: Record<string, string> = domain === 'skills' ? { cwd } : { sessionId };
      const method = grokBuildSourceLists[domain];
      const value = await client.request(method, params, options);
      serializeBoundedCanonicalJson(value, { maximumBytes: 2 * 1024 * 1024, maximumDepth: 32 });
      matches(isDeepStrictEqual(Object.keys(record(value)), ['result']));
      const result = record(value).result;
      // Skills are workspace-wide unless the reply itself identifies a session.
      const scoped = domain !== 'skills' || !everySessionHeader(result, row => !Object.hasOwn(row, 'sessionId'));
      matches(matchesSessionClaims(result, { sessionId, cwd, ...(scoped && { activity: 'idle' as const }) }));
      if (scoped) checkSession(result, method);
      if (!everySessionHeader(result, completeInventory)) throw new ControlError('incomplete', phase, 'nativeSources');
      return value;
    }
    try {
      verifyPlugin(await read('plugins'), root, sources.plugin);
      verifySkills(await read('skills'), root, sources.plugin);
      verifyHooks(await read('hooks'), root, grokHome, sources.postToolUse);
      verifyServer(await read('mcp'), root, sources.stdio);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof ControlError) throw error;
      throw new ControlError('mismatch', phase, 'nativeSources');
    }
  };
}
