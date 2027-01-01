// ------------------------------------------------------------------------------------------------
//                nativeQuery.ts - Short-lived Claude Code queries for instance reads (D35, D34, checklist 11)
// ------------------------------------------------------------------------------------------------
// Catalog, environment and quota reads before any session open Claude Code exactly as a session does
// (the same query options, environment, executable and MCP servers) and read what it reports without a
// turn. Each query is closed on every exit and its process group has ended before the read settles;
// dispose joins reads still in flight. A failed read reports one content-free diagnostic. Like a session, a read
// learns from Claude's report of its configuration once it has answered its handshake, and holds Claude's stderr
// until then (reportLearning.ts).

import { randomUUID } from 'node:crypto';

import { ControlError, type ProviderStderrOption } from '@agen-ai/provider-kit';

import type { ClaudeCodeControlSourcePolicy } from '../../controlTypes.js';
import type { ClaudeCodeConfigurationQuery } from '../configurationReport.js';
import { createClaudeCodeProcessReporter, type ClaudeCodeDiagnosticsOptions, type ClaudeCodeReportMissing } from '../diagnostics.js';
import { ClaudeCodeProviderError } from '../errors.js';
import type { ClaudeCodeMcpServerConfig, ClaudeCodeProcessHost } from '../publicTypes.js';
import { claudeCodeLaunchServers, createClaudeCodeQueryOptions } from '../queryOptions.js';
import type { ClaudeAgentSdkModule } from '../sdk/contracts.js';
import { waitForClaudeCodeCaller } from '../session/callerWait.js';
import { openClaudeCodeConnection, type ClaudeCodeNativeConnection } from '../session/native.js';
import type { ClaudeCodeProcessInputs } from '../processInputs.js';
import type { ClaudeCodeReportHooks } from '../reportLearning.js';
import type { ClaudeCodeProcessRegistry } from '../session/processRegistry.js';

export const CLAUDE_CODE_NATIVE_READ_TIMEOUT_MS = 60_000;

export interface ClaudeCodeNativeQueriesInput {
  readonly loadSdk: () => Promise<ClaudeAgentSdkModule>;
  readonly env: Readonly<Record<string, string>>;
  readonly pathToClaudeCodeExecutable: () => string | undefined;
  readonly mcpServers?: Readonly<Record<string, ClaudeCodeMcpServerConfig>>;
  readonly diagnostics: ClaudeCodeDiagnosticsOptions;
  readonly stderr?: ProviderStderrOption;
  readonly timeoutMs?: number;
  /** Before Claude Code starts in `cwd`: the provider's read of the configuration it will load there (learning.ts). */
  readonly beforeStart?: (cwd: string, signal?: AbortSignal, inputs?: ClaudeCodeProcessInputs, mcpServers?: ClaudeCodeNativeQueriesInput['mcpServers']) => Promise<void>;
  /**
   * Once Claude Code has answered its handshake: the provider's read of its report, which its stderr waits for, telling `hooks` how
   * the status reply settled and when the read ended (reportLearning.ts).
   */
  readonly afterStart?: (query: ClaudeCodeConfigurationQuery, cwd: string, signal: AbortSignal, hooks: ClaudeCodeReportHooks, inputs?: ClaudeCodeProcessInputs) => Promise<void>;
  /** A read's inputs in `cwd` with the servers it launches with (processInputs.ts): the read before Claude starts fills their record, and its report their replies. */
  readonly processInputs?: (cwd: string, mcpServers?: ClaudeCodeNativeQueriesInput['mcpServers']) => ClaudeCodeProcessInputs;
  /** The read's held stderr reached its bound before its report was read. */
  readonly onHoldExceeded?: () => void;
  /** The read's process went on without Claude's MCP report, and why (diagnostics.ts). */
  readonly onReportMissing?: (why: ClaudeCodeReportMissing) => void;
  /** The read's held stderr left while values its status reply carried still waited for the full read. */
  readonly onValuesPending?: () => void;
  /** The read's held stderr left while servers whose fields Claude left out still waited for the full read's definitions. */
  readonly onFieldsPending?: () => void;
  /** The instance's registry of every process it starts, which its dispose waits on. */
  readonly processes?: ClaudeCodeProcessRegistry;
  /** How each process is started and its group stopped (the operating system's, unless the instance was given another). */
  readonly processHost?: ClaudeCodeProcessHost;
  /** The instance's signal, which its disposal's owner aborts: every read ends with it. */
  readonly instance: AbortSignal;
}

export interface ClaudeCodeNativeReadRequest {
  /** Prefix of the diagnostic reason code, such as `claude_code_catalog_discovery`. */
  readonly purpose: string;
  readonly control?: { readonly sourcePolicy: ClaudeCodeControlSourcePolicy; readonly check: () => void };
  readonly cwd: string;
  readonly signal?: AbortSignal;
}

export type ClaudeCodeNativeQueries = ReturnType<typeof createClaudeCodeNativeQueries>;

export function createClaudeCodeNativeQueries(input: ClaudeCodeNativeQueriesInput) {
  const work = new Set<Promise<unknown>>();

  async function run<Result>(request: ClaudeCodeNativeReadRequest, read: (connection: ClaudeCodeNativeConnection, settings?: unknown) => Promise<Result>,
    timeout: AbortSignal): Promise<Result> {
    const signal = AbortSignal.any([input.instance, timeout, ...(request.signal ? [request.signal] : [])]);
    // The servers this launch hands Claude Code, its own copy. The read's files, kept from the read before Claude starts for every run
    // of its reader, and its report's replies: every release of its held stderr classifies them first, from spawn on.
    const mcpServers = input.mcpServers && claudeCodeLaunchServers(input.mcpServers);
    const inputs = input.processInputs?.(request.cwd, mcpServers);
    const reporter = createClaudeCodeProcessReporter({ ...input.diagnostics, ...(input.stderr ? { stderr: input.stderr } : {}), hold: true, ...(inputs ? { inputs } : {}),
      ...(input.onHoldExceeded ? { onHoldExceeded: input.onHoldExceeded } : {}), ...(input.onReportMissing ? { onReportMissing: input.onReportMissing } : {}),
      ...(input.onValuesPending ? { onValuesPending: input.onValuesPending } : {}), ...(input.onFieldsPending ? { onFieldsPending: input.onFieldsPending } : {}) });
    const fail = (cause?: unknown) => {
      if (input.instance.aborted || request.signal?.aborted) return;
      reporter.fail(`${request.purpose}_${timeout.aborted ? 'timeout' : 'failed'}`, cause);
    };
    let connection: ClaudeCodeNativeConnection | undefined;
    try {
      const executable = input.pathToClaudeCodeExecutable();
      // No prompt is sent, so no tool runs; without handlers Claude Code applies its own default to an MCP elicitation.
      const options = createClaudeCodeQueryOptions({
        cwd: request.cwd, opening: { kind: 'create', sessionId: randomUUID() }, env: input.env,
        ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
        ...(mcpServers ? { mcpServers } : {}),
        stderr: reporter.onStderr, abortController: new AbortController(),
      });
      const { control } = request;
      if (control) {
        options.settingSources = [...control.sourcePolicy.settingSources];
        options.strictMcpConfig = control.sourcePolicy.strictMcpConfig;
        options.mcpServers = {};
        options.mcpServersDelivery = 'argv';
        options.pluginDelivery = 'argv';
        options.persistSession = false;
        control.check();
      }
      const sdk = control ? await waitForClaudeCodeCaller(input.loadSdk(), signal) : await input.loadSdk();
      await input.beforeStart?.(request.cwd, signal, inputs, mcpServers);
      signal.throwIfAborted();
      connection = await openClaudeCodeConnection({ sdk, options, signal, stderr: reporter.onStderr, onSpawned: reporter.spawned,
        ...(control ? { requireVerifiedSpawn: true, beforeSpawn: () => { signal.throwIfAborted(); control.check(); } } : {}),
        ...(input.processes ? { registry: input.processes } : {}), ...(input.processHost ? { host: input.processHost } : {}) });
      control?.check();
      // Share one native reply between masking and source verification. Never substitute
      // an independent second settings read for an absent or malformed first reply.
      let settings: unknown;
      await input.afterStart?.(connection.query, request.cwd, signal, {
        status: reporter.statusSettled, waiting: reporter.waiting, read: reporter.reportRead,
        ...(control && { onRawSettings: (value: unknown) => { settings = value; } }),
      }, inputs);
      void reporter.settle();
      control?.check();
      return await waitForClaudeCodeCaller(read(connection, settings), signal);
    } catch (error) {
      fail((error as { exit?: unknown } | null | undefined)?.exit ?? error);
      if (request.signal?.aborted) throw request.signal.reason;
      if (request.control && error instanceof ControlError) throw error;
      throw new ClaudeCodeProviderError(`${request.purpose}_failed`, 'Claude Code did not answer the read.');
    } finally {
      const closed = await connection?.close();
      await reporter.finish();
      if (request.control && closed === false) throw new ControlError('uncertain', 'discover');
    }
  }

  return Object.freeze({
    read<Result>(request: ClaudeCodeNativeReadRequest, read: (connection: ClaudeCodeNativeConnection, settings?: unknown) => Promise<Result>): Promise<Result> {
      input.instance.throwIfAborted();
      request.signal?.throwIfAborted();
      const pending = run(request, read, AbortSignal.timeout(input.timeoutMs ?? CLAUDE_CODE_NATIVE_READ_TIMEOUT_MS));
      work.add(pending);
      const forget = () => { work.delete(pending); };
      pending.then(forget, forget);
      return pending;
    },
    /** Waits for the reads in flight, which the instance's abort (`instance`) ends. */
    async dispose(): Promise<void> {
      while (work.size > 0) await Promise.allSettled([...work]);
    },
  });
}
