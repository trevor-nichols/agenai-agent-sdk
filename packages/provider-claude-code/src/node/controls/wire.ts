// ------------------------------------------------------------------------------------------------
//                wire.ts - Verify the SDK's native command before its first and only spawn
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';
import { ControlError } from '@agen-ai/provider-kit';

import { claudeCodeControlSchema } from '../../controlReceipt.js';
import { claudeCodeControlFields, claudeCodeInitializeField, type ClaudeCodeControlSelection } from '../../controlTypes.js';
import type { ClaudeCodeQueryOptions, ClaudeCodeSpawnedProcess, ClaudeCodeSpawnOptions } from '../sdk/contracts.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';
import { inspectClaudeCodeInitializeWrite, inspectClaudeCodeSources } from './sourceWire.js';

/** Expectations come from the consented selection, independently of the options writer.
 * A discovery query has only the SDK preset, empty settings sources and strict empty MCP. */
function expectedArguments(id: string, choice?: ClaudeCodeControlSelection): Set<string> {
  const flags = new Set([
    '--output-format stream-json', '--verbose', '--input-format stream-json', '--include-hook-events',
    '--include-partial-messages', `--session-id=${id}`,
  ]);
  if (choice) flags.add('--permission-prompt-tool=stdio');
  if (!choice || choice.persistSession === false) flags.add('--no-session-persistence');
  if (!choice || choice.tools === 'preset') flags.add('--tools=default');
  else if (choice.tools) flags.add(`--tools=${choice.tools.join(',')}`);
  if (!choice) return flags;

  if (choice.restricted) flags.add('--restricted');
  if (choice.permissionPrompts) flags.add(`--permission-prompts=${choice.permissionPrompts}`);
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
  return flags;
}

function matchesArguments(args: readonly string[], expected: Set<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    let flag = args[i]!;
    if (typeof flag !== 'string' || (!flag.startsWith('--json-schema=') && /\s/u.test(flag))) return false;
    if (flag === '--settings' || flag === '--mcp-config' || flag === '--output-format' || flag === '--input-format') {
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

/** The child already has these arguments even if the subsequent initialize write fails. */
function recordDelivery(control: ClaudeCodeControlRuntime, initialize: boolean) {
  for (const key of Object.keys(claudeCodeControlFields) as (keyof ClaudeCodeControlSelection)[]) {
    if (claudeCodeInitializeField(control.selection, key) !== initialize) continue;
    const value = control.selection[key];
    if (value === undefined) continue;
    control.observer.sent(key, claudeCodeControlSchema.fields[key].destinations[0]!, value);
  }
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
    || !isDeepStrictEqual(options.extraArgs, choice?.restricted ? { restricted: null } : undefined)
    || options.permissionPrompts !== choice?.permissionPrompts
    || env.CLAUDE_CODE_AUTO_COMPACT_WINDOW !== undefined
    || env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE !== choice?.autoCompactPercent?.toString()
    || env.DISABLE_COMPACT !== (choice?.compaction === 'disabled' ? '1' : undefined)
    || env.DISABLE_AUTO_COMPACT !== (choice?.compaction === 'manual' ? '1' : undefined)) {
    throw new ControlError('mismatch', phase);
  }
  const flags = expectedArguments(id, choice);
  const initialize = inspectClaudeCodeSources(options, control, flags);
  let attempted = false;
  let delivered = false;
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
      if (control) recordDelivery(control, false);
      if (initialize && control) {
        inspectClaudeCodeInitializeWrite(child, initialize, () => {
          control.check();
          if (failure) throw failure;
        }, () => {
          recordDelivery(control, true);
          delivered = true;
        }, error => { failure ??= error; });
      } else delivered = true;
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
      if (!delivered) throw new ControlError('incomplete', phase);
    },
  };
}
