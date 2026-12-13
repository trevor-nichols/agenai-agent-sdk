// ------------------------------------------------------------------------------------------------
//                signOut.ts - Claude's own `auth logout`, settled only by a fresh status read (D47)
// ------------------------------------------------------------------------------------------------

import type { AgentProviderOperationResult } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import {
  createClaudeCodeWriteOwner, joinClaudeCodeDisposal, ownClaudeCodeReceipt, waitForClaudeCodeCaller, type ClaudeCodeWriteOwner,
} from '../session/callerWait.js';
import { createClaudeCodeInFlight, sendClaudeCodeWrite } from '../session/sent.js';
import type { ClaudeCodeProcessRegistry } from '../session/processRegistry.js';
import { runClaudeCodeAuthCommand } from './command.js';
import { claudeCodeAuthenticationError, type ClaudeCodeAccountObservation } from './types.js';

export interface ClaudeCodeSignOutInput {
  readonly commandPath: () => string | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly harnessLogs: readonly string[];
  readonly ownerSignal: AbortSignal;
  readonly beforeStart?: (signal?: AbortSignal) => Promise<void>;
  readonly registry?: ClaudeCodeProcessRegistry;
  /** The release function, or undefined while a login or sign-out holds the config home. */
  readonly claim: () => (() => void) | undefined;
  /** The read after logout: bounded by its own deadline and the instance, not the caller. */
  readonly confirm: () => Promise<ClaudeCodeAccountObservation | undefined>;
  readonly redact: (text: string) => string;
  readonly report: (diagnostic: ProviderDiagnostic) => void;
  readonly owe: (operation: string, receipt: Promise<unknown>) => void;
  readonly disposalWrites: ClaudeCodeWriteOwner;
  readonly reportLate: (operation: string, outcome: string) => void;
  readonly onCompleted: () => void;
}

export function createClaudeCodeSignOut(input: ClaudeCodeSignOutInput) {
  const pending = createClaudeCodeInFlight<'logout', { receipt: Promise<AgentProviderOperationResult>; owner: ClaudeCodeWriteOwner }>();
  const accepted = () => ({ status: 'accepted' } as const);
  const failed = (code: string, message: string): AgentProviderOperationResult =>
    ({ status: 'failed', error: claudeCodeAuthenticationError(code, message) });

  async function dispatch(command: string, release: () => void): Promise<AgentProviderOperationResult> {
    try {
      const result = await runClaudeCodeAuthCommand({
        command, args: ['auth', 'logout'], cwd: input.cwd, env: input.env, timeoutMs: input.timeoutMs,
        signal: input.ownerSignal, ...(input.beforeStart ? { beforeStart: input.beforeStart } : {}), ...(input.registry ? { registry: input.registry } : {}),
      });
      const failure = result.kind === 'exited'
        ? (result.exitCode === 0 ? undefined : 'claude_code_logout_failed')
        : result.kind === 'aborted' ? undefined : `claude_code_logout_${result.kind}`;
      if (result.groupUnconfirmed) {
        input.report({ reasonCode: 'claude_code_auth_process_group_unconfirmed', exitCode: result.exitCode, signal: result.signal,
          stderrBytes: result.stderrBytes, harnessLogs: input.harnessLogs });
      }
      if (failure !== undefined) {
        input.report({
          reasonCode: failure, exitCode: result.exitCode, signal: result.signal,
          stderrBytes: result.stderrBytes, harnessLogs: input.harnessLogs,
        });
      }
      if (result.kind === 'spawn_failed') return failed('claude_code_logout_failed', 'Claude Code could not start its sign-out.');
      // The command's whole process group has exited, so this read is the harness's final word.
      let after: ClaudeCodeAccountObservation | undefined;
      try {
        if (!input.ownerSignal.aborted) after = await input.confirm();
      } catch (error) {
        if (!input.ownerSignal.aborted) throw error;
      }
      if (after?.status.state === 'unauthenticated') {
        input.onCompleted();
        return { status: 'completed' };
      }
      if (after?.status.state === 'authenticated') {
        return failed('claude_code_logout_incomplete', 'Claude Code still reports a signed-in account after signing out.');
      }
      return { status: 'accepted' };
    } finally {
      release();
    }
  }

  return Object.freeze({
    /** A repeated sign-out joins the one in flight; only the instance's end stops it once Claude Code runs it. */
    run(signal?: AbortSignal): AgentProviderOperationResult | Promise<AgentProviderOperationResult> {
      const existing = pending.get('logout');
      if (existing) return waitForClaudeCodeCaller(existing.receipt, signal, accepted, existing.owner.enter());
      const command = input.commandPath();
      if (command === undefined) return failed('claude_code_executable_not_found', 'The installed Claude Code executable was not found.');
      const release = input.claim();
      if (release === undefined) {
        return failed('claude_code_login_in_progress', 'Claude Code is already changing its sign-in.');
      }
      const owner = createClaudeCodeWriteOwner();
      const leave = owner.enter();
      const forget = joinClaudeCodeDisposal(owner, input.ownerSignal, input.disposalWrites);
      const receipt = sendClaudeCodeWrite<AgentProviderOperationResult>('sign_out', ({ promise, resolve }) => {
        ownClaudeCodeReceipt([owner], 'sign_out', promise, (result) => result.status, input.reportLate);
        resolve(dispatch(command, release));
      }, input.owe);
      receipt.then(forget, forget);
      pending.start('logout', { receipt, owner }, receipt);
      return waitForClaudeCodeCaller(receipt, signal, accepted, leave);
    },
  });
}
