// ------------------------------------------------------------------------------------------------
//                executable.ts - Claude Code executable resolution and probes (M11-2, D20)
// ------------------------------------------------------------------------------------------------
// An explicit absolute path wins; 'bundled' forces the SDK's own binary; otherwise `claude` on the PATH
// (the user's own self-updating install) and then the bundled binary. Probes run in their own process
// group with a deadline and an environment without credentials, and never start a session.

import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseHarnessVersion } from '@agen-ai/provider-kit';
import { resolveHarnessBinary } from '@agen-ai/provider-kit/node';

import { runClaudeCodeAuthCommand } from './authentication/command.js';
import type { ClaudeCodeProcessRegistry } from './session/processRegistry.js';

export type ClaudeCodeExecutableOption = string | 'bundled' | undefined;

export interface ClaudeCodeExecutable {
  /** Passed as pathToClaudeCodeExecutable; undefined lets the SDK use its bundled binary. */
  readonly sessionPath: string | undefined;
  /** The absolute binary the CLI commands (`--version`, `auth ...`) run, or undefined when none was found. */
  readonly commandPath: string | undefined;
  readonly source: 'configured' | 'path' | 'bundled';
}

const PROBE_MAX_BYTES = 256 * 1_024;
const PROBE_TIMEOUT_MS = 10_000;

/** The platform binary the installed SDK ships, located through the SDK's own optional dependency. */
export function locateBundledClaudeCode(sdkEntry: string | undefined): string | undefined {
  if (!sdkEntry) return undefined;
  try {
    const require = createRequire(sdkEntry.startsWith('file:') ? fileURLToPath(sdkEntry) : sdkEntry);
    return require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
  } catch {
    return undefined;
  }
}

export function resolveClaudeCodeExecutable(input: {
  readonly option: ClaudeCodeExecutableOption;
  readonly env: Readonly<Record<string, string>>;
  readonly sdkEntry?: string;
}): ClaudeCodeExecutable {
  if (input.option !== undefined && input.option !== 'bundled') {
    if (!isAbsolute(input.option)) throw new TypeError('pathToClaudeCodeExecutable must be absolute or "bundled".');
    return Object.freeze({ sessionPath: input.option, commandPath: input.option, source: 'configured' as const });
  }
  const onPath = input.option === 'bundled' ? null : resolveHarnessBinary({ command: 'claude', env: input.env });
  if (onPath) return Object.freeze({ sessionPath: onPath, commandPath: onPath, source: 'path' as const });
  return Object.freeze({ sessionPath: undefined, commandPath: locateBundledClaudeCode(input.sdkEntry), source: 'bundled' as const });
}

export interface ClaudeCodeProbeResult {
  readonly version?: string;
  /** `--permission-mode` choices from the installed `--help`, in Claude's order. */
  readonly permissionModes: readonly string[];
  readonly launchOptions?: Readonly<{ restricted: boolean; permissionPrompts: boolean; structuredOutput: boolean }>;
  /** Login methods from `claude auth help login`, such as `--claudeai` and `--console`. */
  readonly loginMethods: readonly string[];
}

export function parseClaudeCodePermissionModes(help: string): readonly string[] {
  const start = help.indexOf('--permission-mode');
  if (start < 0) return [];
  const choices = /\(choices:([^)]*)\)/su.exec(help.slice(start, start + 600))?.[1];
  return choices ? [...choices.matchAll(/"([^"]+)"/gu)].map((match) => match[1]!) : [];
}

export function parseClaudeCodeLoginMethods(help: string): readonly string[] {
  return [...help.matchAll(/^[ \t]+(--(?:claudeai|console|sso))(?=\s|$)/gmu)].map((match) => match[1]!);
}

interface ClaudeCodeProbeInput {
  readonly commandPath: string | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly registry?: ClaudeCodeProcessRegistry;
  /** A controlled discovery needs only the executable version and permission choices. */
  readonly checkDiscovery?: () => void;
  readonly onFailure: (reasonCode: string) => void;
}

async function runProbeCommand(input: ClaudeCodeProbeInput, args: readonly string[], reasonCode: string): Promise<string | undefined> {
  const command = input.commandPath;
  if (!command) return undefined;
  const result = await runClaudeCodeAuthCommand({
    ...(input.checkDiscovery && { beforeSpawn: input.checkDiscovery }),
    command, args, cwd: input.cwd, env: input.env,
    maxBytes: PROBE_MAX_BYTES, timeoutMs: input.timeoutMs ?? PROBE_TIMEOUT_MS,
    ...(input.signal ? { signal: input.signal } : {}), ...(input.registry ? { registry: input.registry } : {}),
  });
  if (result.kind === 'exited' && result.exitCode === 0 && !result.groupUnconfirmed) return Buffer.from(result.stdout).toString('utf8');
  if (!input.signal?.aborted) input.onFailure(reasonCode);
  return undefined;
}

export async function probeClaudeCodeLoginMethods(input: ClaudeCodeProbeInput): Promise<readonly string[] | undefined> {
  const help = await runProbeCommand(input, ['auth', 'help', 'login'], 'claude_code_login_help_probe_failed');
  return help === undefined ? undefined : Object.freeze(parseClaudeCodeLoginMethods(help));
}

export async function probeClaudeCode(input: ClaudeCodeProbeInput): Promise<ClaudeCodeProbeResult> {
  if (!input.commandPath) {
    input.onFailure('claude_code_executable_not_found');
    return { permissionModes: [], loginMethods: [] };
  }
  const readingVersion = runProbeCommand(input, ['--version'], 'claude_code_version_probe_failed');
  const readHelp = () => runProbeCommand(input, ['--help'], 'claude_code_help_probe_failed');
  // A declined controlled launch must leave no sibling probe in flight.
  const [version, help, loginMethods] = await Promise.all([
    readingVersion,
    input.checkDiscovery ? readingVersion.then(value => value ? readHelp() : undefined) : readHelp(),
    input.checkDiscovery ? undefined : probeClaudeCodeLoginMethods(input),
  ]);
  const parsed = parseHarnessVersion(version?.trim() ?? '');
  return Object.freeze({
    ...(parsed ? { version: parsed } : {}),
    permissionModes: Object.freeze(parseClaudeCodePermissionModes(help ?? '')),
    ...(input.checkDiscovery && { launchOptions: Object.freeze({
      restricted: /^[ \t]+--restricted(?=\s|$)/mu.test(help ?? ''),
      permissionPrompts: /^[ \t]+--permission-prompts(?=\s|$)/mu.test(help ?? ''),
      structuredOutput: /^[ \t]+--json-schema(?=\s|$)/mu.test(help ?? ''),
    }) }),
    loginMethods: loginMethods ?? [],
  });
}
