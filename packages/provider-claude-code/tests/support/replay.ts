// ------------------------------------------------------------------------------------------------
//                replay.ts - One recorded session through the public driver, for mechanical matrices
// ------------------------------------------------------------------------------------------------
// `replayFixture` runs the scripted SDK double; `replayPeer` runs the installed Claude Agent SDK against
// the scripted `claude` peer, so whole stdout frames (envelopes included) reach the real SDK. Both
// drive the same public actions (support/program.ts) and answer every request with one fixed choice.
// A replay tests mapping and redaction, never timing (checklist 12): its drive deadline, the provider's
// learning budget and its bounds on Claude's context-usage answer and on Claude's short commands default
// far beyond any load, and `firedTimers` names any one that fired, so a caller reports it as a timing
// failure rather than as a difference. Timing has its own tests. Every host path outside the replay's
// throwaway home that the provider reads is fixed as absent (support/replayHost.ts), so the host never
// varies a replay.

import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, type AgentRequest } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver, type ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import {
  createScriptedClaudeSdk, loadClaudeCodeCliProbes, writeScriptedClaudeCodeExecutable, type ClaudeCodeSdkFixture,
  type ScriptedClaudeCodeExecutableBehavior,
} from '@agen-ai/provider-claude-code/testing';

import { drive, type DriveReaction, type DriveRecord, type DriveTurnActions } from './drive.js';
import './replayHost.js';
import { replayProgram, type ReplayProgram } from './program.js';

export { fixedAnswer } from './drive.js';

/** The drive's deadline, unless a caller sets its own. */
export const REPLAY_DEADLINE_MS = 60_000;
/** The provider's `limits.credentialReadMs`, `limits.contextUsageReadMs` and `limits.probeTimeoutMs`, unless a caller sets its own. */
export const REPLAY_CREDENTIAL_READ_MS = 60_000;
export const REPLAY_CONTEXT_USAGE_MS = 60_000;
export const REPLAY_PROBE_MS = 60_000;
/** Longer than one replay with every timer spent (its probes, its opening's reads, then its turns) and its close's own graces. */
export const REPLAY_BOUND_MS = 240_000;
/** A test running a pool of replays (a recording's every case): several times its longest run on a saturated runner (over 900 s). */
export const REPLAY_SUITE_MS = 3_600_000;

type ReadGate = NonNullable<NonNullable<Parameters<typeof createScriptedClaudeSdk>[1]>['holdReads']>;

export interface ReplayResult {
  readonly outputs: readonly AgentProviderOutput[];
  readonly requests: readonly AgentRequest[];
  /** What the provider wrote to Claude Code: replies, controls and prompts, in order. */
  readonly replies: readonly unknown[];
  /** Scripted: recorded event indexes acted on. Peer: steps and response frames written to the SDK. */
  readonly delivered: ReadonlySet<number | string>;
  /** Peer only: every stdout frame written, in order, as `source recorded-frame` (before live ids replace recorded ones). */
  readonly written: readonly string[];
  readonly diagnostics: readonly unknown[];
  readonly errors: readonly unknown[];
  readonly returned: readonly unknown[];
  readonly deadlineHit: boolean;
}

export interface ReplayInput {
  readonly program?: ReplayProgram;
  readonly deadlineMs?: number;
  readonly probes?: ScriptedClaudeCodeExecutableBehavior['probes'];
  /**
   * Drive the provider's own instance (driver.materialize) instead of the validating registry, whose
   * runtime stops a closing turn before the provider's close runs, so what the provider publishes while
   * closing is observable.
   */
  readonly direct?: boolean;
  /** Acts on outputs as they arrive (support/drive.ts). */
  readonly react?: DriveReaction;
  /** Scripted: called as the SDK delivers each recorded event (by index), before the provider sees it. */
  readonly onDelivered?: (index: number) => void;
  /** Scripted: reads and control replies that wait, as a slow Claude Code would (the SDK double's `holdReads`). */
  readonly holdReads?: ReadGate;
  /** Scripted: the `claude` probe executable answers each command this many seconds late. */
  readonly probeDelaySeconds?: number;
  readonly turnActions?: DriveTurnActions;
  /** The outputs exactly as published, per-run identities kept. */
  readonly raw?: boolean;
}

const UNSETTLED = 'claude_code_credentials_unsettled';
const CONTEXT_USAGE_UNANSWERED = 'claude_code_context_usage_unanswered';
/** A replay's `claude` always answers these commands at once, so only their bound (or a host refusing the spawn) fails one. */
const PROBES_UNANSWERED = ['claude_code_version_probe_failed', 'claude_code_help_probe_failed', 'claude_code_login_help_probe_failed',
  'claude_code_auth_status_timeout'];

/** The replay's timers that fired: the drive's deadline, and the provider's own bounds (their warnings or diagnostics say so). */
export function firedTimers(result: Pick<ReplayResult, 'outputs' | 'diagnostics' | 'deadlineHit'>): string[] {
  const diagnosed = (code: string) => result.diagnostics.some((diagnostic) => (diagnostic as { reasonCode?: unknown } | undefined)?.reasonCode === code);
  const unsettled = result.outputs.some((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
    && (output.event.payload as { code?: unknown }).code === UNSETTLED) || diagnosed(UNSETTLED);
  return [...(result.deadlineHit ? ['the drive deadline'] : []), ...(unsettled ? ['the credential read budget'] : []),
    ...(diagnosed(CONTEXT_USAGE_UNANSWERED) ? ['the context usage bound'] : []),
    ...(PROBES_UNANSWERED.some(diagnosed) ? ['the probe bound'] : [])];
}

/** Each timer that fired in any of `runs` (by name), as its own failure. */
export function timerFailures(label: string, runs: Readonly<Record<string, Pick<ReplayResult, 'outputs' | 'diagnostics' | 'deadlineHit'>>>): string[] {
  return Object.entries(runs).flatMap(([run, result]) => firedTimers(result).map((timer) => `${label}: ${timer} fired in the ${run} replay`));
}

/** The recorded `claude --version`, `--help`, `auth help login` and subscription `auth status` answers. */
export function recordedProbes(): NonNullable<ScriptedClaudeCodeExecutableBehavior['probes']> {
  const probes = loadClaudeCodeCliProbes() as { version: { bundled: string }; help: { bundled: string }; authHelp: { login: string };
    authStatus: Record<string, { exitCode: number; stdout: string }> };
  return { version: probes.version.bundled, help: probes.help.bundled, authHelp: probes.authHelp.login, authStatus: probes.authStatus.subscription! };
}

/**
 * Per-run identities become placeholders: the working directory, this run's own conversation id (in the
 * binding, providerRefs and fork anchors) and the session nonce in provider-made ids such as
 * `claude-request-subject:<nonce>:1` and `claude-plan:<nonce>:1:<digest>`. A conversation id the provider
 * dropped or altered is not this run's own, so it still differs from another run's placeholder.
 */
function placeholders(directory: string, returned: readonly unknown[]) {
  const conversation = returned.map((value) => (value as { conversationId?: unknown } | undefined)?.conversationId)
    .find((value): value is string => typeof value === 'string' && value.length > 0);
  const text = (value: string) => {
    const relative = value.split(directory).join('/workspace');
    return (conversation ? relative.split(conversation).join('<conversation>') : relative)
      .replace(/(claude[a-z-]*):[0-9a-f]{12}:/gu, '$1:<nonce>:');
  };
  // Bytes (an artifact's source, for example) are compared and searched as the text they carry.
  return <T>(value: T): T => JSON.parse(JSON.stringify(value, (_key, entry: unknown) => (ArrayBuffer.isView(entry)
    ? { utf8: text(Buffer.from(entry.buffer, entry.byteOffset, entry.byteLength).toString('utf8')) }
    : typeof entry === 'string' ? text(entry) : entry))) as T;
}

async function withDirectory<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-replay-')));
  try { return await run(directory); } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

function driverOptions(directory: string, environment: Readonly<Record<string, string>>, path: string, options: Partial<ClaudeCodeProviderOptions>,
  record: DriveRecord): ClaudeCodeProviderOptions {
  return {
    pathToClaudeCodeExecutable: path, onDiagnostic: (diagnostic) => record.diagnostics.push(diagnostic), ...options,
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...environment, ...options.env },
    limits: { credentialReadMs: REPLAY_CREDENTIAL_READ_MS, contextUsageReadMs: REPLAY_CONTEXT_USAGE_MS, probeTimeoutMs: REPLAY_PROBE_MS, ...options.limits },
  };
}

async function run(options: ClaudeCodeProviderOptions, directory: string, program: ReplayProgram, input: ReplayInput, record: DriveRecord) {
  try {
    const driver = createClaudeCodeProviderDriver(options);
    const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-replay'), driverConfiguration: {} };
    const opening = {
      sessionId: parseAgentSessionId('claude-replay-session'), workingDirectory: directory,
      configuration: { kind: 'selected' as const, revision: parseAgentConfigurationRevisionId('replay-1'), catalogRevision: 1, selections: [] },
    };
    const deadlineMs = input.deadlineMs ?? REPLAY_DEADLINE_MS;
    if (input.direct) {
      const instance = await driver.materialize(definition);
      try { await drive(instance as never, opening, program, deadlineMs, record, input.react, input.turnActions); } finally { await instance.dispose?.(); }
      return;
    }
    const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
    try {
      await drive(registry.requireInstance(definition.instanceId), opening, program, deadlineMs, record, input.react, input.turnActions);
    } finally {
      await registry.dispose();
    }
  } catch (error) {
    record.errors.push(error);
  }
}

const emptyRecord = (): DriveRecord => ({ outputs: [], requests: [], diagnostics: [], errors: [], returned: [], deadlineHit: false });

/** A shell `claude` that answers only the probes, for replays where the scripted SDK stands in for sessions. */
async function writeProbeExecutable(directory: string, probes: NonNullable<ReplayInput['probes']>, delaySeconds?: number): Promise<string> {
  const texts = { version: probes.version ?? '', help: probes.help ?? '', authHelp: probes.authHelp ?? '', status: probes.authStatus?.stdout ?? '' };
  for (const [name, text] of Object.entries(texts)) await writeFile(join(directory, `probe-${name}.txt`), text);
  const path = join(directory, 'claude');
  await writeFile(path, `#!/bin/sh\n${delaySeconds ? `sleep ${delaySeconds}\n` : ''}case "$1 $2 $3" in\n  "--version  ") cat "${directory}/probe-version.txt" ;;\n`
    + `  "--help  ") cat "${directory}/probe-help.txt" ;;\n  "auth help login") cat "${directory}/probe-authHelp.txt" ;;\n`
    + `  "auth status --json") cat "${directory}/probe-status.txt"; exit ${probes.authStatus?.exitCode ?? 0} ;;\n  *) exit 2 ;;\nesac\n`);
  await chmod(path, 0o755);
  return path;
}

export async function replayFixture(fixture: ClaudeCodeSdkFixture, options: Partial<ClaudeCodeProviderOptions> = {},
  input: ReplayInput = {}): Promise<ReplayResult> {
  return withDirectory(async (directory) => {
    const record = emptyRecord();
    const sdk = createScriptedClaudeSdk([fixture], {
      ...(input.onDelivered ? { onDelivered: input.onDelivered } : {}), ...(input.holdReads ? { holdReads: input.holdReads } : {}),
    });
    const executable = await writeProbeExecutable(directory, input.probes ?? recordedProbes(), input.probeDelaySeconds);
    await run({ ...driverOptions(directory, {}, executable, options, record), sdk: async () => sdk as never },
      directory, input.program ?? replayProgram(fixture), input, record);
    const placeholder = input.raw ? <T>(value: T) => value : placeholders(directory, record.returned);
    return {
      outputs: placeholder(record.outputs), requests: placeholder(record.requests), diagnostics: record.diagnostics, errors: record.errors,
      returned: placeholder(record.returned), deadlineHit: record.deadlineHit, written: [],
      replies: placeholder([...sdk.received.permissionReplies, ...sdk.received.elicitationReplies, ...sdk.received.dialogReplies,
        ...sdk.received.controls.filter((control) => control.action !== 'close' && !REPORT_READS.has(control.action))]),
      delivered: sdk.received.delivered[0] ?? new Set(),
    };
  });
}

/** The SDK's frames to Claude Code without the ids it draws at random. */
/**
 * Claude Code's reports of its own configuration, read whenever it may have reloaded (how many depends on timing, as a read in flight
 * is joined): read-only, so never among what the provider wrote that matters to Claude.
 */
const REPORT_READS = new Set(['getSettings', 'mcpServerStatus']);
const REPORT_SUBTYPES = new Set(['get_settings', 'mcp_status']);

function sdkFrames(lines: readonly string[]): unknown[] {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((frame) => !(frame.type === 'control_request' && REPORT_SUBTYPES.has(String((frame.request as { subtype?: unknown } | undefined)?.subtype))))
    .map((frame) => {
      if (frame.type === 'control_request') return { control: frame.request };
      if (frame.type === 'control_response') return { reply: frame.response };
      if (frame.type === 'user') return { user: { ...frame, uuid: undefined, session_id: undefined } };
      return frame;
    });
}

export async function replayPeer(behavior: ScriptedClaudeCodeExecutableBehavior, program: ReplayProgram,
  options: Partial<ClaudeCodeProviderOptions> = {}, input: ReplayInput = {}): Promise<ReplayResult> {
  return withDirectory(async (directory) => {
    const record = emptyRecord();
    const executable = await writeScriptedClaudeCodeExecutable(directory, { ...behavior, probes: input.probes ?? recordedProbes() });
    await run(driverOptions(directory, executable.environment, executable.path, options, record), directory, program, input, record);
    const lines = (await readFile(executable.traffic, 'utf8')).split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { pid: number; out?: number | string; in?: string; recorded?: string });
    // The session's own launch first, then any other launch (an instance query), each in its own order.
    const launches = [...Map.groupBy(lines, (entry) => entry.pid).values()]
      .sort((a, b) => Number(b.some((entry) => entry.in?.includes('"type":"user"'))) - Number(a.some((entry) => entry.in?.includes('"type":"user"')))
        || JSON.stringify(a.map((entry) => entry.in ?? entry.recorded)).localeCompare(JSON.stringify(b.map((entry) => entry.in ?? entry.recorded))));
    const traffic = launches.flat();
    const placeholder = input.raw ? <T>(value: T) => value : placeholders(directory, record.returned);
    return {
      outputs: placeholder(record.outputs), requests: placeholder(record.requests), diagnostics: record.diagnostics, errors: record.errors,
      returned: placeholder(record.returned), deadlineHit: record.deadlineHit,
      replies: placeholder(sdkFrames(traffic.flatMap((entry) => (entry.in === undefined ? [] : [entry.in])))),
      delivered: new Set(traffic.flatMap((entry) => (entry.out === undefined ? [] : [entry.out]))),
      written: traffic.flatMap((entry) => (entry.out === undefined ? [] : [`${String(entry.out)} ${entry.recorded!}`])),
    };
  });
}
