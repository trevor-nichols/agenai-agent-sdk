// ------------------------------------------------------------------------------------------------
//                closeHarness.ts - A resumed session on a scripted Codex whose every step a close test can hold, delay or vary - Dependencies: fixesProbedInstance, testing
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { parseAgentProviderConversationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_MESSAGE_BACKLOG_LIMIT } from '../../src/node/messageBacklog.js';
import type { CodexJsonObject } from '../../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import { applySelection } from './effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance } from './fixesProbedInstance.js';
import { settleWithin } from './providerExecutionReader.js';
import { codexTestConfiguration } from './testConfiguration.js';
import { DEFAULT_PRESET, PLAN_PRESET } from './turnPlanCodex.js';

export const THREAD = 'thread-at-close';
export const TURN = { id: 'native-at-close', items: [], status: 'inProgress' };
const COMPACTION = { id: 'native-compaction', items: [], status: 'inProgress' };
/** The requests that change what Codex's thread holds or runs. */
const WRITES = new Set(['thread/resume', 'turn/start', 'turn/interrupt', 'thread/settings/update', 'thread/compact/start', 'turn/steer']);

function readsDuringMaterialization(): boolean {
  const previous = Error.stackTraceLimit;
  try {
    // The callback crosses the application and publication boundaries before reaching this fixture.
    Error.stackTraceLimit = Math.max(previous, 30);
    return new Error().stack?.includes('materializeCodexSession') === true;
  } finally {
    Error.stackTraceLimit = previous;
  }
}

export interface CloseScript {
  /** The replacement process holds its answer to this request until the test releases it. */
  readonly holdReopenAt?: 'initialize' | 'config/read' | 'thread/resume';
  /** At the replacement's final source check before its resume. */
  readonly beforeResume?: () => void;
  /** What the environment's authority reads now; a change makes a source no longer current. */
  readonly authority?: () => string;
  readonly onDiagnostic?: (reason: string) => void;
  readonly initialApproval?: 'never' | 'codex-default';
  readonly requestTimeoutMs?: number;
  readonly reopenDelayMs?: number;
  readonly clock?: () => void;
  readonly holdInterrupt?: boolean;
  readonly holdPlanReturn?: boolean;
  readonly holdCloseRestore?: boolean;
  readonly holdReplacementModes?: boolean;
  /** The first process exits as a plan turn lists collaboration modes, before its turn/start. */
  readonly exitAtModes?: true;
  /** Turns run until interrupted; Codex ends the turn before answering the interrupt, `replyDelayMs` later. */
  readonly running?: { readonly endFirst: boolean; readonly replyDelayMs?: number };
  /**
   * Codex answers `turn/start` without naming its turn, which runs until interrupted: `notified` names it in a
   * `turn/started` written before that answer, `silent` never names it.
   */
  readonly startWithoutId?: 'notified' | 'silent';
  /** A compaction's native turn runs until interrupted. */
  readonly compactionRuns?: true;
  /** The running turn asks for a command approval. */
  readonly approval?: true;
  /** Before answering the close's own update, Codex writes a full backlog nobody reads, so the answer waits in its output. */
  readonly bufferCloseRestore?: true;
  /** Right after the turn starts, Codex writes a full backlog the turn's reader, stopped once it saw the start, never takes. */
  readonly unreadBacklog?: true;
  /** Codex ignores the end of its input, as a hung one does, and exits only when signalled. */
  readonly ignoresShutdown?: true;
  /** `limits.terminationGracePeriodMs`; Codex's own default otherwise. */
  readonly terminationGracePeriodMs?: number;
}

/** A resumed session on a scripted Codex whose thread approval policy starts at `on-request`. */
export async function closeHarness(t: TestContext, script: CloseScript = {}) {
  let processes = 0;
  let approval = 'on-request';
  const sent: { generation: number; method: string; params: CodexJsonObject }[] = [];
  const replies: unknown[] = [];
  const reasons: string[] = [];
  /** The signals the provider sent a Codex that ignores its shutdown. */
  const signals: NodeJS.Signals[] = [];
  const reopenRead = Promise.withResolvers<() => void>();
  const reached = Promise.withResolvers<() => void>();
  /** Settles with Codex's answer to a held plan return: accepted, or `refused`. */
  const returning = Promise.withResolvers<(refused?: boolean) => void>();
  const restoring = Promise.withResolvers<() => void>();
  const modesReady = Promise.withResolvers<void>();
  const turnStarted = Promise.withResolvers<void>();
  let replacementRead = false;
  let sourceChecks = 0;
  let finishTurn: (() => void) | undefined;
  const harness = await materializeProbedCodexInstance({
    session: () => {
      const generation = ++processes;
      const made = createScriptedCodexProcess([], (message, codex) => {
        if (!('method' in message)) { replies.push(message); return; }
        if (!('id' in message)) return;
        const { id, method } = message;
        const params = (message.params ?? {}) as CodexJsonObject;
        if (WRITES.has(method)) sent.push({ generation, method, params });
        if (method !== 'turn/interrupt' && typeof params.approvalPolicy === 'string') approval = params.approvalPolicy;
        const end = (turn = TURN) => codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { ...turn, status: 'interrupted' } } });
        const respond = (reply: () => void) => {
          if (generation !== 2) { reply(); return; }
          if (method === script.holdReopenAt) reached.resolve(reply);
          else if (script.reopenDelayMs) setTimeout(reply, script.reopenDelayMs);
          else reply();
        };
        if (method === 'thread/resume') {
          respond(() => codex.push({ id, result: { thread: { id: THREAD }, approvalPolicy: approval, approvalsReviewer: 'user', model: 'gpt-6.1-sol',
            reasoningEffort: 'medium', sandbox: { type: 'readOnly' }, activePermissionProfile: { id: ':read-only', extends: null } } }));
        } else if (method === 'config/read') {
          respond(() => { if (generation === 2) replacementRead = true; codex.push({ id, result: { config: CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config as CodexJsonObject, origins: {} } }); });
        } else if (method === 'collaborationMode/list') {
          if (script.exitAtModes && generation === 1) codex.exit(1);
          else if (generation === 2 && script.holdReplacementModes) modesReady.resolve();
          else codex.push({ id, result: { data: [PLAN_PRESET, DEFAULT_PRESET] } });
        } else if (method === 'turn/start') {
          if (script.startWithoutId) {
            if (script.startWithoutId === 'notified') codex.push({ method: 'turn/started', params: { threadId: THREAD, turn: TURN } });
            codex.push({ id, result: { turn: { items: [], status: 'inProgress' } } });
          } else {
            codex.push({ id, result: { turn: TURN } });
            codex.push({ method: 'turn/started', params: { threadId: THREAD, turn: TURN } });
          }
          finishTurn = () => codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { ...TURN, status: 'completed' } } });
          if (script.approval) {
            codex.push({ id: 'native-approval', method: 'item/commandExecution/requestApproval', params: {
              threadId: THREAD, turnId: TURN.id, itemId: 'command-1', reason: 'Run the tests?', command: 'pnpm test',
              availableDecisions: ['accept', 'acceptForSession', 'decline'] } });
          }
          turnStarted.resolve();
          if (script.unreadBacklog) {
            setTimeout(() => {
              for (let index = 0; index < CODEX_MESSAGE_BACKLOG_LIMIT + 10; index++) {
                codex.push({ method: 'thread/name/updated', params: { threadId: 'thread-elsewhere', threadName: `name ${index}` } });
              }
            }, 50);
          }
          if (!script.running && !script.startWithoutId && !script.approval) finishTurn();
        } else if (method === 'turn/interrupt') {
          const turn = params.turnId === COMPACTION.id ? COMPACTION : TURN;
          const reply = () => codex.push({ id, result: {} });
          if (script.holdInterrupt) return;
          if (!script.running?.endFirst) { reply(); end(turn); }
          else { end(turn); if (script.running.replyDelayMs) setTimeout(reply, script.running.replyDelayMs); else reply(); }
        } else if (method === 'thread/settings/update' && script.holdPlanReturn && generation === 1
          && params.collaborationMode !== undefined && params.approvalPolicy === undefined
          && sent.filter((row) => row.method === method).length === 1) {
          returning.resolve((refused) => codex.push(refused ? { id, error: { code: -32600, message: 'Codex refused the update.' } } : { id, result: {} }));
        } else if (method === 'thread/settings/update' && script.holdCloseRestore && params.approvalPolicy !== undefined) {
          restoring.resolve(() => codex.push({ id, result: {} }));
        } else if (method === 'thread/settings/update' && script.bufferCloseRestore && params.approvalPolicy === 'on-request') {
          for (let index = 0; index < CODEX_MESSAGE_BACKLOG_LIMIT; index++) {
            codex.push({ method: 'thread/name/updated', params: { threadId: 'thread-elsewhere', threadName: `name ${index}` } });
          }
          codex.push({ id, result: {} });
        } else if (method === 'thread/compact/start') {
          codex.push({ id, result: {} });
          codex.push({ method: 'turn/started', params: { threadId: THREAD, turn: COMPACTION } });
          if (!script.compactionRuns) end(COMPACTION);
        } else respond(() => codex.push({ id, result: method === 'thread/settings/update' ? {} : { userAgent: 'codex_cli_rs/0.167.2' } }));
      });
      if (script.ignoresShutdown) {
        const obey = made.ignoreShutdown();
        const child = made.process as unknown as { kill: (signal?: NodeJS.Signals) => boolean };
        const kill = child.kill.bind(child);
        child.kill = (signal = 'SIGTERM') => {
          signals.push(signal);
          obey();
          return kill(signal);
        };
      }
      return made;
    },
    options: {
      onDiagnostic(diagnostic) { reasons.push(diagnostic.reasonCode); script.onDiagnostic?.(diagnostic.reasonCode); },
      environmentAuthority() {
        if (replacementRead && readsDuringMaterialization() && ++sourceChecks === 2) script.beforeResume?.();
        return script.authority?.() ?? 'fixed';
      },
      now() { script.clock?.(); return new Date(); },
      limits: {
        requestTimeoutMs: script.requestTimeoutMs ?? 1_000,
        ...(script.terminationGracePeriodMs === undefined ? {} : { terminationGracePeriodMs: script.terminationGracePeriodMs }),
      },
    },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  assert.equal(harness.adapter.resumption.kind, 'supported');
  const session = await harness.adapter.resumption.resumeSession({ sessionId, workingDirectory,
    configuration: codexTestConfiguration('at-close', { approval_policy: script.initialApproval ?? 'codex-default', sandbox_mode: 'codex-default', model: 'codex-default' }),
    binding: { conversationId: parseAgentProviderConversationId(THREAD) } });
  const start = (name: string, interactionMode: 'default' | 'plan' = 'default') =>
    session.startTurn({ turnId: parseAgentTurnId(name), parts: [{ type: 'text', text: 'Continue.' }], interactionMode });
  const settled = (outputs: AsyncIterable<AgentProviderOutput>) => Array.fromAsync(outputs).then(() => 'completed', (error: Error) => error.name);
  const count = (reason: string) => reasons.filter((each) => each === reason).length;
  return {
    session, sent, replies, start, settled, reached: reached.promise, returning: returning.promise, restoring: restoring.promise,
    modesReady: modesReady.promise, turnStarted: turnStarted.promise, finishTurn: () => finishTurn!(), reopenRead: reopenRead.promise,
    killed: () => harness.sessions.map((process) => process.killed()), signals, approval: () => approval,
    reports: () => ({ notRestored: count('codex_settings_not_restored'), notApplied: count('codex_settings_not_applied') }),
  };
}

export type CloseCodex = Awaited<ReturnType<typeof closeHarness>>;

/** A completed turn that leaves `never` on the thread, which the close returns to `on-request`. */
export async function neverAccepted(codex: CloseCodex) {
  await applySelection(codex.session, 'approval_policy', 'never');
  assert.equal(await settleWithin(codex.settled(codex.start('first').outputs), 'the first turn'), 'completed');
  assert.equal(codex.approval(), 'never');
}
