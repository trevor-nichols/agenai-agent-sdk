// ------------------------------------------------------------------------------------------------
//                core.ts - The state one Claude Code session's ingress, turns and teardown share
// ------------------------------------------------------------------------------------------------

import type { AgentSessionId } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { ClaudeCodeControlRuntime } from '../controls/runtime.js';
import type { ClaudeCodeDiagnosticsOptions, ClaudeCodeProcessReporter } from '../diagnostics.js';
import type { ClaudeCodeLearningOutcome } from '../learning.js';
import type { ClaudeCodeCollaborationGraph, CollaborationNode } from '../mapping/collaboration.js';
import type { ClaudeCodeRequestBridge } from '../requests/bridge.js';
import type { NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeUsage, ClaudeCodeUsageOrigin } from '../usage.js';
import type { ClaudeCodeWriteOwner } from './callerWait.js';
import type { ClaudeCodeFlow, ClaudeCodeFlowLimits } from './flow.js';
import type { ClaudeCodeModes } from './modes.js';
import type { ClaudeCodeNativeConnection } from './native.js';
import type { ClaudeCodeRouterContext } from './router.js';
import type { ClaudeCodeSessionState } from './state.js';
import type { ClaudeCodeSteering } from './steering.js';
import type { ClaudeCodeTurnState } from './turn.js';

export interface ClaudeCodeRuntimeInput {
  readonly control?: ClaudeCodeControlRuntime;
  readonly sessionId: AgentSessionId;
  readonly nativeSessionId: string;
  readonly cwd: string;
  readonly fresh: boolean;
  readonly usageOrigin: (claudeCodeVersion: string | undefined) => ClaudeCodeUsageOrigin;
  readonly structuredOutput: boolean;
  readonly outputSchema?: unknown;
  readonly displayPolicy?: ProviderDisplayPolicy;
  readonly diagnostics: ClaudeCodeDiagnosticsOptions;
  readonly reporter: ClaudeCodeProcessReporter;
  readonly now: () => Date;
  readonly interruptGraceMs?: number;
  readonly flowLimits?: Partial<ClaudeCodeFlowLimits>;
  /** Read Claude Code's report of its configuration again (it reloaded); nothing waits. */
  readonly refreshCredentials?: () => Promise<'learned' | 'unfinished'>;
  /** Before a turn's prompt is written: the turn's own read, until it returns, its budget is spent or the turn is canceled. */
  readonly beforePrompt?: (signal: AbortSignal) => Promise<ClaudeCodeLearningOutcome>;
  /** Aborted when the instance is disposed: nothing reaches Claude's stdin after it. */
  readonly instance?: AbortSignal;
  readonly disposalWrites?: ClaudeCodeWriteOwner;
  /** Why output protection is incomplete for the instance, in the order it happened (a turn warns of each it has not yet). */
  readonly incomplete?: () => readonly string[];
  /** Whether encrypted keys are still being opened in the background, and how many runs have started (a turn during which one does warns). */
  readonly keysPending?: () => boolean;
  readonly keysStarted?: () => number;
  /** Launched with Claude's documented bypass companion flag, so its plan dialog offers Bypass Permissions. */
  readonly bypassPermissionsAvailable: boolean;
  /** Claude's `--help` mode choices as the session opened, which the catalog offers. */
  readonly permissionModes: readonly string[];
  /** Each close call while it runs, which the instance's dispose joins (one after close finished, re-stopping Claude Code, included). */
  readonly admit?: (close: Promise<unknown>) => void;
  /** Registers cleanup work the instance owes until it settles (a restore's open receipt), which the instance's dispose joins. */
  readonly owe?: (name: string, work: Promise<unknown>) => unknown;
}

/**
 * What a session's `close` or the instance's `dispose` left behind when it returned: `completed` once every step finished and every
 * Claude Code it ended is confirmed gone; `owed` while work goes on past it (Claude Code's own shutdown still running, a step past the
 * deadline) or a stop could not be confirmed, which the next close or dispose stops again.
 */
export type ClaudeCodeCleanup = Readonly<{ cleanup: 'completed' | 'owed' }>;

/**
 * The raw driver returns its interim ClaudeCodeCleanup receipt until the provider moves to the shared receipt format.
 * The registry normalizes it to AgentCleanupOutcome.
 */
export const claudeCodeCleanupResult = (cleanup: Promise<ClaudeCodeCleanup>): Promise<void> => cleanup as Promise<unknown> as Promise<void>;

/** Output a frame produced while no turn was running, published at the start of the next turn. */
export type ClaudeCodeHeldEntry =
  | Readonly<{ kind: 'frame'; message: NativeRecord }>
  | Readonly<{ kind: 'node'; node: CollaborationNode }>;

export interface ClaudeCodeSessionCore {
  readonly input: ClaudeCodeRuntimeInput;
  readonly run: <T>(operation: () => T) => T;
  readonly graph: ClaudeCodeCollaborationGraph;
  readonly bridge: ClaudeCodeRequestBridge;
  readonly steering: ClaudeCodeSteering;
  readonly routerContext: ClaudeCodeRouterContext;
  /** Turn id to the native message uuid Claude's own fork resumes at, within the current conversation. */
  readonly anchors: Map<string, string>;
  readonly held: ClaudeCodeHeldEntry[];
  readonly flow: ClaudeCodeFlow;
  readonly limits: ClaudeCodeFlowLimits;
  /** Turns whose own compact_boundary arrived after their prompt was dispatched (ports/compaction.ts). */
  readonly compacted: Set<string>;
  /** Resolves when the session starts closing: nothing from then on waits on a reply Claude may withhold. */
  readonly closing: Promise<void>;
  /** `detail`: a sent call its caller stopped waiting for, settled (its operation and outcome). */
  readonly report: (reasonCode: string, detail?: Readonly<{ operation: string; outcome: string }>) => void;
  /** Every permission-mode write, and Claude's mode as it answered and reported it. */
  readonly modes: ClaudeCodeModes;
  state: ClaudeCodeSessionState;
  usage: ClaudeCodeUsage;
  connection: ClaudeCodeNativeConnection | undefined;
  active: ClaudeCodeTurnState | undefined;
  status: 'open' | 'failed' | 'closing' | 'closed';
  /** Set when close begins: the one monotonic deadline (performance.now()) every close phase draws on, none starting a grace of its own. */
  closeBy: number | undefined;
  lastChainUuid: string | undefined;
  assistantError: string | undefined;
}
