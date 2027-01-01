// ------------------------------------------------------------------------------------------------
//                open.ts - Create, resume and branch a Claude Code session (B4, D9 of MS011)
// ------------------------------------------------------------------------------------------------
// Branching is Claude Code's own: `resume` with `forkSession` and `resumeSessionAt` at the kept turn's
// last chain entry, in the conversation the anchor names, so Claude writes a new session and the source
// is untouched (non-destructive). A selected permission mode is applied through Claude's own setter once
// the session has started, so the mode Claude reports first is its own default (D24). An opening that
// throws holds no native resources and reports one diagnostic (D34, D47). Before Claude Code starts, the
// provider reads the configuration files it will load; once Claude has answered its handshake, Claude's
// own report of what it loaded; and again before each turn's prompt. Each wait is bounded (learning.ts). Claude's stderr is
// held from spawn until the opening's wait for that report ends (reportLearning.ts).

import { randomUUID } from 'node:crypto';

import type { AgentProviderBranchSessionInput, AgentProviderCreateSessionInput, AgentProviderResumeSessionInput, AgentProviderSession } from '@agen-ai/agent-runtime';
import { ControlError, createAbortScope, compareHarnessVersions, createProviderSessionBinding, type ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { claudeCodeOpeningSelections } from '../configuration.js';
import { claudeCodeCallbackFailure, invokeClaudeCodeCallback, createClaudeCodeProcessReporter, emitClaudeCodeDiagnostic, type ClaudeCodeDiagnosticsOptions } from '../diagnostics.js';
import { ClaudeCodeProviderError } from '../errors.js';
import type { ClaudeCodeLearning, ClaudeCodeLearningBudget, ClaudeCodeLearningRead } from '../learning.js';
import type { ClaudeCodeParsedJson } from '../parsedJson.js';
import { applyClaudeCodeControls } from '../controls/options.js';
import type { ClaudeCodeControlRuntime } from '../controls/runtime.js';
import { verifyClaudeCodeStartup, verifyClaudeCodeSettingsAtInput } from '../controls/startup.js';
import { claudeCodeAppliedMode } from '../permissionModes.js';
import { createClaudeCodeProcessInputs, type ClaudeCodeProcessInputs, type ClaudeCodeSecureStores } from '../processInputs.js';
import type { ClaudeCodeExecutionLimits, ClaudeCodeMcpServerConfig, ClaudeCodeProcessHost } from '../publicTypes.js';
import { claudeCodeLaunchServers, createClaudeCodeQueryOptions, type ClaudeCodeSessionOpening } from '../queryOptions.js';
import {
  CLAUDE_CODE_MCP_STATUS_UNREPORTED, CLAUDE_CODE_MCP_VALUES_PENDING, CLAUDE_CODE_STDERR_HOLD_EXCEEDED, claudeCodeReportRead,
} from '../reportLearning.js';
import type { ClaudeAgentSdkModule, NativeRecord } from '../sdk/contracts.js';
import { admitClaudeCodeClose } from './disposal.js';
import type { ClaudeCodeFlowLimits } from './flow.js';
import { abortable, openClaudeCodeConnection } from './native.js';
import { createClaudeCodeSessionPorts } from './ports.js';
import type { ClaudeCodeProcessRegistry } from './processRegistry.js';
import { createClaudeCodeRuntime } from './runtime.js';
import { parseClaudeCodeForkAnchor } from './teardown.js';

/** Claude Code 2.1.277 started counting a resumed session's earlier usage in its first result. */
const RESUME_TOTALS_RECORDED_RELEASE = '2.1.277';

import type { ClaudeCodeWriteOwner } from './callerWait.js';

export interface ClaudeCodeOpeningOptions {
  readonly control?: ClaudeCodeControlRuntime;
  readonly disposalWrites: ClaudeCodeWriteOwner;
  readonly loadSdk: () => Promise<ClaudeAgentSdkModule>;
  readonly env: Readonly<Record<string, string>>;
  readonly pathToClaudeCodeExecutable?: string;
  readonly mcpServers?: Readonly<Record<string, ClaudeCodeMcpServerConfig>>;
  readonly executionLimits?: ClaudeCodeExecutionLimits;
  readonly displayPolicy?: ProviderDisplayPolicy;
  readonly diagnostics: ClaudeCodeDiagnosticsOptions;
  readonly learning: ClaudeCodeLearning;
  /** The configuration files Claude Code will read when it starts in `cwd` (learning.ts). */
  readonly readFiles: (cwd: string, inputs?: ClaudeCodeProcessInputs, mcpServers?: ClaudeCodeOpeningOptions['mcpServers']) => ClaudeCodeLearningRead;
  /** Aborted when the instance is disposed: no Claude Code starts after it. */
  readonly instance: AbortSignal;
  /** Why output protection is incomplete for this instance, in the order it happened. */
  readonly incomplete: () => readonly string[];
  /** A plugin option in Claude Code's configuration the provider cannot trace (readiness reports protection incomplete). */
  readonly onUntraced: () => void;
  /** Output protection is incomplete for this instance, for `reasonCode` and this session's process (readiness reports it). */
  readonly onIncomplete: (reasonCode: string, outcome?: string) => void;
  /** A reported server's configuration Claude's report leaves out or projects, which no definition supplies. */
  readonly onFieldsHidden?: () => void;
  /** Claude's secure storage as the instance's latest read found it (reportLearning.ts). */
  readonly stores?: ClaudeCodeSecureStores;
  /** The documents the instance's reads have parsed, by their exact text (parsedJson.ts). */
  readonly parsed?: ClaudeCodeParsedJson;
  readonly stderr?: 'ignore' | 'inherit' | ((chunk: Uint8Array) => void);
  readonly permissionModes: () => readonly string[];
  readonly models: () => readonly NativeRecord[];
  readonly onModels: (models: readonly NativeRecord[]) => void;
  readonly now: () => Date;
  readonly interruptGraceMs?: number;
  readonly contextUsageReadMs?: number;
  readonly flowLimits?: Partial<ClaudeCodeFlowLimits>;
  /** The instance's registry of every process it starts, which its dispose waits on (processRegistry.ts). */
  readonly processes?: ClaudeCodeProcessRegistry;
  /** Each session handed out, by its close, until that close finishes, and each close call while it runs: dispose closes and joins them. */
  readonly sessions?: Set<() => Promise<unknown>>;
  /** By conversation, the observed exit of the Claude Code a closing session ran: a resume or a branch of it starts once that is observed. */
  readonly exits?: Map<string, Promise<void>>;
  /** The operating system sessions run Claude Code on; the real one by default. */
  readonly processHost?: ClaudeCodeProcessHost;
  /** Registers cleanup work in the instance's ledger until it settles (ledger.ts). */
  readonly owe?: (name: string, work: Promise<unknown>) => unknown;
}

/** `budget`: the opening's one learning budget, which a cold instance's own probe for it has already drawn on. */
type Opening = (
  | Readonly<{ kind: 'create'; context: AgentProviderCreateSessionInput }>
  | Readonly<{ kind: 'resume'; context: AgentProviderResumeSessionInput }>
  | Readonly<{ kind: 'branch'; context: AgentProviderBranchSessionInput }>
) & Readonly<{ budget?: ClaudeCodeLearningBudget }>;

function nativeOpening(opening: Opening): ClaudeCodeSessionOpening {
  if (opening.kind === 'create') return { kind: 'create', sessionId: randomUUID() };
  if (opening.kind === 'resume') return { kind: 'resume', sessionId: opening.context.binding.conversationId };
  const anchor = parseClaudeCodeForkAnchor(opening.context.source.throughTurn.historyAnchor);
  if (!anchor) throw new ClaudeCodeProviderError('claude_code_branch_anchor_invalid', 'The branch point is not a Claude Code turn anchor.');
  return { kind: 'branch', sourceSessionId: anchor.conversationId ?? opening.context.source.binding.conversationId,
    sessionId: randomUUID(), resumeSessionAt: anchor.messageUuid };
}

export async function openClaudeCodeSession(options: ClaudeCodeOpeningOptions, opening: Opening): Promise<AgentProviderSession> {
  const context = opening.context;
  const output = opening.kind === 'create' ? opening.context.output : undefined;
  // The kit supplies its immutable approved request here. Keep that exact object
  // through query construction, the last prompt check and native result validation.
  const control = options.control && output ? Object.freeze({ ...options.control, output }) : options.control;
  if (control) {
    control.check();
    if (opening.kind !== 'create' || control.sessionId !== context.sessionId || control.workingDirectory !== context.workingDirectory
      || options.mcpServers || options.executionLimits) throw new ControlError('unsupported', 'open');
    if (options.control?.output !== undefined || (output !== undefined) !== !!control.checkSessionOutput) {
      throw new ControlError('mismatch', 'open');
    }
  }
  const native = control ? { kind: 'create' as const, sessionId: control.nativeSessionId } : nativeOpening(opening);
  const selections = claudeCodeOpeningSelections(context.configuration);
  const report = { exitCode: null, signal: null, stderrBytes: 0, harnessLogs: options.diagnostics.harnessLogs };
  // The servers this launch hands Claude Code, its own copy: what masks its output is what it was given.
  const mcpServers = options.mcpServers && claudeCodeLaunchServers(options.mcpServers);
  // What this process's reads of its configuration found, the read before Claude starts first, and its report's replies: kept for
  // every later run, and classified before any of its held stderr leaves (processInputs.ts).
  const inputs = createClaudeCodeProcessInputs({
    env: options.env, cwd: context.workingDirectory, get plugins() { return runtime.state.pluginPaths; },
    ...(mcpServers ? { dynamic: mcpServers } : {}),
    onDiverged: () => emitClaudeCodeDiagnostic(options.diagnostics, { ...report, reasonCode: 'claude_code_configuration_mirror_diverged' }),
    onUntraced: options.onUntraced, ...(options.onFieldsHidden ? { onFieldsHidden: options.onFieldsHidden } : {}),
    ...(options.stores ? { stores: options.stores } : {}), ...(options.parsed ? { parsed: options.parsed } : {}),
  }, (values) => options.diagnostics.guard?.learn(values));
  const reporter = createClaudeCodeProcessReporter({ ...options.diagnostics, ...(options.stderr ? { stderr: options.stderr } : {}), hold: true, inputs,
    onHoldExceeded: () => options.onIncomplete(CLAUDE_CODE_STDERR_HOLD_EXCEEDED),
    onReportMissing: (why) => options.onIncomplete(CLAUDE_CODE_MCP_STATUS_UNREPORTED, why),
    onValuesPending: () => options.onIncomplete(CLAUDE_CODE_MCP_VALUES_PENDING), onFieldsPending: () => options.onFieldsHidden?.() });
  // What Claude Code reports it loaded: awaited after the handshake and before each prompt, started as Claude reloads.
  const reportRead = (onRawSettings?: (value: unknown) => void) => claudeCodeReportRead(() => runtime.connection?.query, inputs,
    { status: reporter.statusSettled, waiting: reporter.waiting, read: reporter.reportRead, ...(onRawSettings && { onRawSettings }) });
  const readReport = reportRead();
  const unsettled = <Outcome extends string>(outcome: Outcome): Outcome => {
    if (outcome === 'unfinished') emitClaudeCodeDiagnostic(options.diagnostics, { ...report, reasonCode: 'claude_code_credentials_unsettled' });
    return outcome;
  };
  const refreshCredentials = () => options.learning.refresh(readReport).then(unsettled);
  const runtime = createClaudeCodeRuntime({
    ...(control && { control }),
    sessionId: context.sessionId, nativeSessionId: native.sessionId, cwd: context.workingDirectory, fresh: native.kind === 'create',
    structuredOutput: output !== undefined, outputSchema: output?.schema, displayPolicy: options.displayPolicy, diagnostics: options.diagnostics,
    reporter, now: options.now, interruptGraceMs: options.interruptGraceMs, flowLimits: options.flowLimits, refreshCredentials,
    beforePrompt: async (signal) => {
      let raw: unknown;
      const read = control ? reportRead(value => { raw = value; }) : readReport;
      const outcome = unsettled(await options.learning.budget().wait(read, signal));
      if (control && outcome !== 'aborted' && !signal.aborted) {
        const connection = runtime.connection;
        if (!connection) throw new ControlError('incomplete', 'send');
        await verifyClaudeCodeSettingsAtInput(control, raw, connection.query, signal);
      }
      return outcome;
    },
    instance: options.instance, disposalWrites: options.disposalWrites, incomplete: options.incomplete, keysPending: options.learning.keysPending, keysStarted: options.learning.keysStarted,
    bypassPermissionsAvailable: selections.permissionMode === 'bypassPermissions', permissionModes: options.permissionModes(),
    usageOrigin: (version) => native.kind === 'create' ? 'fresh_zero'
      : version && (compareHarnessVersions(version, RESUME_TOTALS_RECORDED_RELEASE) ?? -1) >= 0 ? 'historical' : 'unknown',
    ...(options.sessions ? { admit: (closing: Promise<unknown>) => admitClaudeCodeClose(options.sessions!, closing) } : {}),
    ...(options.owe ? { owe: options.owe } : {}),
  });
  const base = createClaudeCodeQueryOptions({
    cwd: context.workingDirectory, opening: native, env: options.env,
    ...(options.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable } : {}),
    ...(!control && selections.permissionMode === 'bypassPermissions' ? { allowBypassPermissions: true } : {}),
    ...(!control && selections.model ? { model: selections.model } : {}),
    ...(!control && selections.effort ? { effort: selections.effort } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(options.executionLimits ? { executionLimits: options.executionLimits } : {}),
    ...(!control && output ? { outputSchema: output.schema as unknown as Record<string, unknown> } : {}),
    prompts: runtime.prompts,
    stderr: reporter.onStderr, abortController: new AbortController(),
  });
  let sdk: ClaudeAgentSdkModule;
  try {
    sdk = await options.loadSdk();
  } catch {
    reporter.fail('claude_code_sdk_not_installed');
    throw new ClaudeCodeProviderError('claude_code_sdk_not_installed', 'The Claude Agent SDK is not installed.');
  }
  // The opening's own abort, or the instance's dispose, ends every wait in it, and nothing starts after either.
  const caller = context.signal ? AbortSignal.any([context.signal, options.instance]) : options.instance;
  const deadline = control && createAbortScope({
    callerSignal: caller, deadline: new Date(Math.min(Date.now() + 30_000, control.expiresAtMs)),
  });
  const stop = deadline?.signal ?? caller;
  // Every read of the opening (the files before Claude starts, Claude's report after its handshake) shares one budget and one warning.
  const budget = opening.budget ?? options.learning.budget();
  let connection;
  try {
    await budget.wait(options.readFiles(context.workingDirectory, inputs, mcpServers), stop);
    // A conversation still closing has its Claude Code shutting down: the new one waits only for that end, never for a callback.
    const reopened = options.exits?.get(native.kind === 'branch' ? native.sourceSessionId : native.sessionId);
    if (native.kind !== 'create' && reopened) await abortable(reopened, stop);
    stop.throwIfAborted();
    if (control?.checkSessionOutput) {
      if (!control.output) throw new ControlError('mismatch', 'open');
      control.checkSessionOutput(control.output);
    }
    const queryOptions = control ? applyClaudeCodeControls(base, control) : base;
    connection = await openClaudeCodeConnection({ sdk, options: queryOptions, ...(control && { control }), stderr: reporter.onStderr, signal: stop, onSpawned: reporter.spawned,
      unconfirmed: () => emitClaudeCodeDiagnostic(options.diagnostics, { ...report, reasonCode: 'claude_code_process_group_termination_unconfirmed' }),
      ...(options.processes ? { registry: options.processes } : {}), ...(options.processHost ? { host: options.processHost } : {}) });
  } catch (error) {
    deadline?.dispose();
    reporter.fail((error as ClaudeCodeProviderError).reasonCode ?? 'claude_code_session_start_failed',
      (error as { exit?: unknown }).exit ?? { exitCode: null, signal: null });
    await reporter.finish();
    throw error;
  }
  runtime.attach(connection);
  // An opening that does not hand the session out ends everything it started before it rejects (D47): close returns within its deadline,
  // and the opening then waits for Claude Code's own shutdown, with its normal grace.
  const abandon = async () => {
    await runtime.close(true);
    await connection.close();
  };
  let startupSettings: unknown;
  await budget.wait(control ? reportRead(value => { startupSettings = value; }) : readReport, stop);
  // However that wait ended (read, failed, its budget spent, or the opening's abort), Claude's stderr goes on through the guard.
  await reporter.settle();
  if (budget.unfinished()) unsettled('unfinished');
  if (control) {
    try {
      stop.throwIfAborted();
      await verifyClaudeCodeStartup(control, connection, startupSettings, stop, options.contextUsageReadMs, options.permissionModes());
      // The independent query reader can observe conflicting activity during startup.
      const invalidation = control.observer.receipt().invalidation;
      if (invalidation) throw new ControlError(invalidation.code, 'open', invalidation.field);
    } catch (error) {
      await abandon();
      throw error;
    } finally {
      deadline?.dispose();
    }
  }
  if (stop.aborted) {
    await abandon();
    throw stop.reason;
  }
  if (!control && selections.permissionMode !== undefined && claudeCodeAppliedMode(selections.permissionMode) !== connection.initialization.permissionMode) {
    try {
      // The caller's abort and the instance's dispose both end this wait, whatever Claude withholds.
      if (await runtime.selectMode(selections.permissionMode, stop, true) !== 'accepted') throw new Error('not applied');
    } catch {
      // Close ends Claude Code's process group whether or not Claude ever answers; the opening settles after it.
      if (!stop.aborted) reporter.fail('claude_code_configuration_not_applied', { exitCode: null, signal: null });
      await abandon();
      if (stop.aborted) throw stop.reason;
      throw new ClaudeCodeProviderError('claude_code_configuration_not_applied', 'Claude Code did not apply the selected permission mode.');
    }
  }
  // Checked again before the binding is published and the session handed out: a dispose or abort meanwhile ends the opening here.
  if (stop.aborted) {
    await abandon();
    throw stop.reason;
  }
  if (connection.initialization.models.length > 0) options.onModels(connection.initialization.models);
  const binding = createProviderSessionBinding({ conversationId: native.sessionId });
  if (opening.kind !== 'resume') {
    invokeClaudeCodeCallback(claudeCodeCallbackFailure(options.diagnostics), opening.context.onBindingCreated, binding);
  }
  const sessions = options.sessions;
  if (sessions) {
    const close = () => runtime.cleanup();
    sessions.add(close);
    // The session stays the instance's to close until its cleanup completed: an owed close is closed again by the next dispose.
    void runtime.closeStarted.then(close).then((outcome) => { if (outcome.cleanup === 'completed') sessions.delete(close); });
  }
  const exits = options.exits;
  if (exits) {
    void runtime.closeStarted.then(() => {
      const exited = runtime.exited();
      exits.set(native.sessionId, exited);
      return exited.then(() => { if (exits.get(native.sessionId) === exited) exits.delete(native.sessionId); });
    });
  }
  return createClaudeCodeSessionPorts({
    runtime, binding, selections, models: options.models, permissionModes: options.permissionModes(),
    root: typeof process.getuid === 'function' && process.getuid() === 0, onModels: options.onModels, sessionId: context.sessionId,
    contextUsage: { ...(options.contextUsageReadMs ? { timeoutMs: options.contextUsageReadMs } : {}),
      unanswered: () => emitClaudeCodeDiagnostic(options.diagnostics, { ...report, reasonCode: 'claude_code_context_usage_unanswered' }) },
  });
}
