// ------------------------------------------------------------------------------------------------
//                wire.ts - Verify the SDK's native command before its first and only spawn
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';
import { ControlError } from '@agen-ai/provider-kit';

import { claudeCodeControlFields, type ClaudeCodeControlSelection } from '../../controlTypes.js';
import type { ClaudeCodeQueryOptions, ClaudeCodeSpawnedProcess, ClaudeCodeSpawnOptions } from '../sdk/contracts.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';

/** Expectations come from the consented selection, independently of the options writer.
 * A discovery query has only the SDK preset, empty settings sources and strict empty MCP. */
function expectedArguments(id: string, choice?: ClaudeCodeControlSelection): Set<string> {
  const flags = new Set([
    '--output-format stream-json', '--verbose', '--input-format stream-json', '--include-hook-events',
    '--include-partial-messages', `--session-id=${id}`, `--setting-sources=${choice?.settingSources.join(',') ?? ''}`,
  ]);
  if (choice) flags.add('--permission-prompt-tool=stdio');
  if (!choice || choice.strictMcpConfig) flags.add('--strict-mcp-config');
  if (!choice || choice.persistSession === false) flags.add('--no-session-persistence');
  if (!choice || choice.tools === 'preset') flags.add('--tools=default');
  else if (choice.tools) flags.add(`--tools=${choice.tools.join(',')}`);
  if (!choice) return flags;

  flags.add(`--model=${choice.model}`);
  if (choice.effort) flags.add(`--effort=${choice.effort}`);
  if (choice.permissionMode) flags.add(`--permission-mode=${choice.permissionMode}`);
  if (choice.permissionMode === 'bypassPermissions') flags.add('--allow-dangerously-skip-permissions');
  if (choice.allowedTools?.length) flags.add(`--allowedTools=${choice.allowedTools.join(',')}`);
  if (choice.disallowedTools?.length) flags.add(`--disallowedTools=${choice.disallowedTools.join(',')}`);
  const { thinking, executionLimits: limits } = choice;
  if (thinking) {
    flags.add(thinking.type === 'enabled' ? `--max-thinking-tokens=${thinking.budgetTokens}` : `--thinking=${thinking.type}`);
    if (thinking.type !== 'disabled' && thinking.display) flags.add(`--thinking-display=${thinking.display}`);
  }
  if (limits?.maxTurns !== undefined) flags.add(`--max-turns=${limits.maxTurns}`);
  if (limits?.maxBudgetUsd !== undefined) flags.add(`--max-budget-usd=${limits.maxBudgetUsd}`);
  if (limits?.taskBudget) flags.add(`--task-budget=${limits.taskBudget.total}`);
  const settings: Record<string, boolean> = {};
  if (choice.autoMemoryEnabled !== undefined) settings.autoMemoryEnabled = choice.autoMemoryEnabled;
  if (choice.compaction !== undefined) settings.autoCompactEnabled = choice.compaction === 'auto';
  if (choice.fastMode !== undefined) settings.fastMode = choice.fastMode;
  // Byte equality also rules out duplicate JSON keys, which parsing alone could hide.
  if (Object.keys(settings).length) flags.add(`--settings ${JSON.stringify(settings)}`);
  return flags;
}

function matchesArguments(args: readonly string[], expected: Set<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    let flag = args[i]!;
    if (typeof flag !== 'string' || /\s/u.test(flag)) return false;
    if (flag === '--settings' || flag === '--output-format' || flag === '--input-format') {
      if (typeof args[i + 1] !== 'string') return false;
      flag += ` ${args[++i]}`;
    }
    if (!expected.delete(flag)) return false;
  }
  return expected.size === 0;
}

// The SDK augments the supplied environment with its own nonsecret process metadata.
// Never admit arbitrary CLI variables by prefix or copy a rejected value into a diagnostic.
function matchesEnvironment(env: NodeJS.ProcessEnv, expected: NodeJS.ProcessEnv): boolean {
  for (const [key, value] of Object.entries(expected)) if (!Object.hasOwn(env, key) || env[key] !== value) return false;
  for (const [key, value] of Object.entries(env)) {
    if (Object.hasOwn(expected, key)) continue;
    switch (key) {
      case 'CLAUDE_AGENT_SDK_VERSION': if (value && /^[\w.+-]{1,100}$/u.test(value)) continue; break;
      case 'CLAUDE_CODE_ENTRYPOINT': if (value === 'sdk-ts') continue; break;
      case 'CLAUDE_CODE_SDK_READS_SESSION_STATE':
      case 'CLAUDE_CODE_SDK_READS_STARTUP_MARKS': if (value === '1') continue; break;
      case 'BUN_ENABLE_CRASH_REPORTING': if (value === '0') continue; break;
    }
    return false;
  }
  return true;
}

export function verifyClaudeCodeSpawn(input: {
  readonly options: ClaudeCodeQueryOptions;
  readonly control?: ClaudeCodeControlRuntime;
  readonly beforeSpawn?: () => void;
  readonly spawn: (request: ClaudeCodeSpawnOptions) => ClaudeCodeSpawnedProcess;
}) {
  const { options, control } = input;
  const phase = control ? 'open' : 'discover';
  const command = options.pathToClaudeCodeExecutable;
  const cwd = control?.workingDirectory ?? options.cwd;
  const id = control?.nativeSessionId ?? options.sessionId;
  const env = { ...options.env };
  const choice = control?.selection;
  if (control && (typeof options.canUseTool !== 'function' || typeof options.onElicitation !== 'function')) {
    throw new ControlError('incomplete', 'open');
  }
  if (!command || !cwd || !id || !options.env || options.cwd !== cwd || options.sessionId !== id
    || !isDeepStrictEqual(options.systemPrompt, { type: 'preset', preset: 'claude_code' })
    || !isDeepStrictEqual(options.mcpServers, {}) || options.plugins || options.hooks
    || (options.mcpServersDelivery !== undefined && options.mcpServersDelivery !== 'argv')
    || (options.pluginDelivery !== undefined && options.pluginDelivery !== 'argv')
    || ('settingsDelivery' in options && options.settingsDelivery !== 'argv')
    || env.DISABLE_COMPACT !== (choice?.compaction === 'disabled' ? '1' : undefined)
    || env.DISABLE_AUTO_COMPACT !== (choice?.compaction === 'manual' ? '1' : undefined)) {
    throw new ControlError('mismatch', phase);
  }
  const flags = expectedArguments(id, choice);
  let attempted = false;
  let launched = false;
  let failure: ControlError | undefined;
  function spawn(request: ClaudeCodeSpawnOptions) {
    if (attempted) {
      failure ??= new ControlError('reused', phase);
      throw failure;
    }
    attempted = true;
    try {
      // Snapshot once, before host callbacks. Forward the very bytes that passed inspection.
      const actual = { ...request, args: [...request.args], env: { ...request.env } };
      if (actual.command !== command || actual.cwd !== cwd || !matchesArguments(actual.args, flags)
        || !matchesEnvironment(actual.env, env)) throw new ControlError('mismatch', phase);
      input.beforeSpawn?.();
      control?.check();
      if (failure) throw failure;
      const child = input.spawn(actual);
      if (control) {
        for (const key of Object.keys(claudeCodeControlFields) as (keyof ClaudeCodeControlSelection)[]) {
          const value = control.selection[key];
          if (value !== undefined) control.observer.sent(key, `queryOptions.${key}`, value);
        }
      }
      launched = true;
      return child;
    } catch (error) {
      if (error instanceof ControlError) failure = error;
      throw error;
    }
  }
  return {
    spawn,
    failure: () => failure,
    verify() {
      if (failure) throw failure;
      if (!launched) throw new ControlError('incomplete', phase);
    },
  };
}
