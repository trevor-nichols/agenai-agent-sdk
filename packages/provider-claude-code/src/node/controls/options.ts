// ------------------------------------------------------------------------------------------------
//                options.ts - A fresh Claude Agent SDK query for one approved launch
// ------------------------------------------------------------------------------------------------

import { relative, sep } from 'node:path';

import { ControlError } from '@agen-ai/provider-kit';

import { isClaudeCodeControlTool } from '../../controlTypes.js';
import type { ClaudeCodeQueryOptions } from '../sdk/contracts.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';

/** Project only host registrations. The native wire check reconstructs these values independently. */
export function registeredClaudeCodeSettings(control: ClaudeCodeControlRuntime) {
  const sources = control.approvedSources;
  return {
    ...structuredClone(sources?.settings),
    ...(sources?.autoMemoryDirectory && { autoMemoryDirectory: sources.autoMemoryDirectory }),
    ...(sources?.plansDirectory && { plansDirectory: relative(control.workingDirectory, sources.plansDirectory).split(sep).join('/') }),
  };
}

// Keep the ordinary callback and process ownership options. A second writer, even one that
// happens to agree today, must not get to set a controlled option or add another transport.
const baseKeys = new Set([
  'abortController', 'env', 'cwd', 'pathToClaudeCodeExecutable', 'sessionId', 'systemPrompt', 'tools',
  'canUseTool', 'onElicitation', 'onUserDialog', 'supportedDialogKinds', 'stderr',
  'forwardSubagentText', 'includePartialMessages', 'includeHookEvents',
]);

export function applyClaudeCodeControls(base: ClaudeCodeQueryOptions, control: ClaudeCodeControlRuntime): ClaudeCodeQueryOptions {
  const choice = control.selection;
  if (Object.keys(base).some(key => !baseKeys.has(key)) || base.sessionId !== control.nativeSessionId
    || base.cwd !== control.workingDirectory || !base.env || !base.pathToClaudeCodeExecutable
    || !base.tools || Array.isArray(base.tools) || base.tools.type !== 'preset' || base.tools.preset !== 'claude_code') {
    throw new ControlError('mismatch', 'open');
  }
  const env = { ...base.env };
  if (['CLAUDE_CODE_EFFORT_LEVEL', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT',
    'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW']
    .some(key => Object.hasOwn(env, key))) throw new ControlError('denied', 'open');
  if (choice.autoCompactPercent !== undefined) env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(choice.autoCompactPercent);
  if (choice.compaction === 'manual') env.DISABLE_AUTO_COMPACT = '1';
  if (choice.compaction === 'disabled') env.DISABLE_COMPACT = '1';

  // The host registers only argv-safe settings and stdio descriptors. Snapshot the
  // native options separately from the registration used for launch verification.
  const sources = control.approvedSources;
  const mcpServers = Object.fromEntries(Object.entries(sources?.mcpServers ?? {}).map(([name, server]) =>
    [name, { ...server, args: [...server.args] }]));
  const plugins = sources?.plugins?.map(path => Object.freeze({ type: 'local' as const, path, skipMcpDiscovery: true }));
  if (plugins) Object.freeze(plugins);
  const settings = {
    ...registeredClaudeCodeSettings(control),
    ...(choice.autoMemoryEnabled !== undefined && { autoMemoryEnabled: choice.autoMemoryEnabled }),
    ...(choice.compaction !== undefined && { autoCompactEnabled: choice.compaction === 'auto' }),
    ...(choice.autoCompactWindow !== undefined && { autoCompactWindow: choice.autoCompactWindow }),
    ...(choice.fastMode !== undefined && { fastMode: choice.fastMode }),
  };
  const options: ClaudeCodeQueryOptions = {
    ...base, env, model: choice.model,
    ...(choice.restricted && { extraArgs: { restricted: null } }),
    ...(choice.permissionPrompts && { permissionPrompts: choice.permissionPrompts }),
    ...(choice.sandbox && { sandbox: { ...choice.sandbox } }),
    ...(control.output && { outputFormat: { type: 'json_schema', schema: { ...structuredClone(control.output.schema) } } }),
    settingSources: [...choice.settingSources], strictMcpConfig: choice.strictMcpConfig, mcpServers,
    mcpServersDelivery: choice.mcpServersDelivery ?? 'argv', pluginDelivery: plugins ? 'initialize' : 'argv',
    ...(plugins && { plugins }),
    ...((choice.sandbox || Object.keys(settings).length > 0) && {
      settings: settings as NonNullable<ClaudeCodeQueryOptions['settings']>, settingsDelivery: choice.settingsDelivery ?? 'argv',
    }),
  };
  if (choice.tools === undefined) delete options.tools;
  else if (choice.tools !== 'preset') {
    if (!choice.tools.every(isClaudeCodeControlTool)) throw new ControlError('unsupported', 'open', 'tools');
    options.tools = [...choice.tools];
  }
  if (choice.allowedTools !== undefined) options.allowedTools = [...choice.allowedTools];
  if (choice.disallowedTools !== undefined) options.disallowedTools = [...choice.disallowedTools];
  if (choice.permissionMode !== undefined) options.permissionMode = choice.permissionMode as ClaudeCodeQueryOptions['permissionMode'];
  if (choice.permissionMode === 'bypassPermissions') options.allowDangerouslySkipPermissions = true;
  if (choice.persistSession !== undefined) options.persistSession = choice.persistSession;
  if (choice.effort !== undefined) options.effort = choice.effort as ClaudeCodeQueryOptions['effort'];
  if (choice.thinking !== undefined) options.thinking = { ...choice.thinking };
  const limits = choice.executionLimits;
  if (limits?.maxTurns !== undefined) options.maxTurns = limits.maxTurns;
  if (limits?.maxBudgetUsd !== undefined) options.maxBudgetUsd = limits.maxBudgetUsd;
  if (limits?.taskBudget !== undefined) options.taskBudget = { total: limits.taskBudget.total };
  return options;
}

/** An acknowledgment covers only its own initialize payload, never connection or execution. */
export function verifyClaudeCodeDelivery(
  control: Pick<ClaudeCodeControlRuntime, 'selection' | 'observer'> | undefined, raw: unknown,
): void {
  const phase = control ? 'open' : 'discover';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ControlError('invalid', phase);
  for (const [key, field, required] of [
    ['plugins_applied', 'pluginsApplied', control?.selection.plugins === 'registered'],
    ['settings_applied', 'settingsApplied', control?.selection.settingsDelivery === 'initialize'],
    ['mcp_servers_applied', 'mcpServersApplied', control?.selection.mcpServersDelivery === 'initialize'],
  ] as const) {
    const entry = Object.getOwnPropertyDescriptor(raw, key);
    if (!entry && required) throw new ControlError('incomplete', phase, field);
    if (!entry) continue;
    if (typeof entry.value !== 'boolean') throw new ControlError('invalid', phase, field);
    if (required) control?.observer.reported(field, 'initialize', entry.value);
    if (entry.value !== required) throw new ControlError('mismatch', phase, field);
  }
}
