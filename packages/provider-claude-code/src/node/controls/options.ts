// ------------------------------------------------------------------------------------------------
//                options.ts - A fresh Claude Agent SDK query for one approved launch
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';

import { isClaudeCodeControlTool } from '../../controlTypes.js';
import type { ClaudeCodeQueryOptions } from '../sdk/contracts.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';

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
  if (['CLAUDE_CODE_EFFORT_LEVEL', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT']
    .some(key => Object.hasOwn(env, key))) throw new ControlError('denied', 'open');
  if (choice.compaction === 'manual') env.DISABLE_AUTO_COMPACT = '1';
  if (choice.compaction === 'disabled') env.DISABLE_COMPACT = '1';

  // Inline settings are a closed dictionary of booleans. Never send paths or private
  // configuration on argv. Older peers do not declare settingsDelivery, so verify the
  // delivery in the actual launch as well. No automatic transport fallback.
  const settings = {
    ...(choice.autoMemoryEnabled !== undefined && { autoMemoryEnabled: choice.autoMemoryEnabled }),
    ...(choice.compaction !== undefined && { autoCompactEnabled: choice.compaction === 'auto' }),
    ...(choice.fastMode !== undefined && { fastMode: choice.fastMode }),
  };
  const options: ClaudeCodeQueryOptions = {
    ...base, env, model: choice.model,
    settingSources: [...choice.settingSources], strictMcpConfig: choice.strictMcpConfig, mcpServers: {},
    mcpServersDelivery: 'argv', pluginDelivery: 'argv',
    ...(Object.keys(settings).length > 0 && { settings, settingsDelivery: 'argv' as const }),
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

/** No initialize payloads are approved here. A positive acknowledgment would indicate
 * an unexpected payload. Missing or false conveys no confirmation for argv settings. */
export function verifyClaudeCodeDelivery(control: ClaudeCodeControlRuntime | undefined, raw: unknown): void {
  const phase = control ? 'open' : 'discover';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ControlError('invalid', phase);
  for (const key of ['settings_applied', 'mcp_servers_applied', 'plugins_applied']) {
    const entry = Object.getOwnPropertyDescriptor(raw, key);
    if (!entry) continue;
    if (typeof entry.value !== 'boolean') throw new ControlError('invalid', phase);
    if (entry.value) throw new ControlError('mismatch', phase);
  }
}
