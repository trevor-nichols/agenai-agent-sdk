// ------------------------------------------------------------------------------------------------
//                learning.ts - Bounded reads of what Claude Code's configuration names as credentials
// ------------------------------------------------------------------------------------------------
// The provider learns credentials from Claude Code's configuration before the native step they protect,
// as it would wait for Claude's own handshake: before Claude Code starts (a session, a probe, a native
// read), the files it will read; once a session's Claude has answered its handshake, and before each
// turn's prompt, Claude's own report of what it loaded (checklist 6). Each opening or turn start makes its
// own reads, never shared with another caller, under ONE budget of waiting: the time its steps spend
// waiting on their reads, so Claude Code's own start and handshake between them never draw on it. Each
// waits only until its read returns, the budget is spent, or its own caller aborts. A read that did not
// finish (the budget ran out, a file it needed could not be read or parsed, or it failed) lets the step
// go on with the set known so far while the caller warns once, content-free. Nothing published ever
// waits: the guard learns a late read's values for every open stream from its next resolution, and
// control signals never pass here. An encrypted key a read finds goes to the background unlocker, which
// runs once all credential reads have settled. Header policy still counts against the caller's wait.

import type { ClaudeCodeLearnedValue } from './credentialVariables.js';
import type { ClaudeCodeCredentialGuard } from './credentials.js';
import { claudeCodeProviderFitted } from './fit.js';
import type { ClaudeCodeKeyUnlocker } from './keyUnlocking.js';

/** How long one opening or turn start waits, in all, for its learning reads. */
export const CLAUDE_CODE_CREDENTIAL_READ_MS = 3_000;

/** `unfinished`: the budget ran out first, or the read failed or could not read all it needed. */
export type ClaudeCodeLearningOutcome = 'learned' | 'unfinished' | 'aborted';

/**
 * A learning read: it calls `unreadable` for anything it needed and could not read, hands each encrypted key and what may open it to
 * `locked`, may `learn` values at once as each source of them settles, and returns what it learned. The optional
 * wait signal ends with the caller's learning outcome as its reason. It never cancels the read.
 * Register header-only work with `trackPolicy` so the budget owns it independently of key discovery.
 */
export type ClaudeCodeLearningRead = (unreadable: () => void, locked: (block: string, passphrases: readonly string[]) => void,
  learn: (values: readonly ClaudeCodeLearnedValue[]) => void, wait?: AbortSignal,
  trackPolicy?: (policy: Promise<void>) => void) => Promise<readonly ClaudeCodeLearnedValue[]>;

/** Published in a turn whose prompt went on, or whose output goes on, before Claude Code's configuration was read in full. */
export const CLAUDE_CODE_CREDENTIALS_UNSETTLED = Object.freeze({ type: 'runtime.warning', payload: Object.freeze({
  code: 'claude_code_credentials_unsettled',
  message: claudeCodeProviderFitted('Claude Code\'s configuration was not read in full in time; the turn goes on with the credentials known so far.') }) } as const);

/** Published in a turn while encrypted keys are still being opened with the passphrases the provider protects (keyUnlocking.ts). */
export const CLAUDE_CODE_KEYS_PENDING = Object.freeze({ type: 'runtime.warning', payload: Object.freeze({
  code: 'claude_code_key_forms_pending',
  message: claudeCodeProviderFitted('An encrypted key is still being opened with its passphrase; until it is, its decrypted forms are not protected.') }) } as const);

/** Published in a session's turn once anything in Claude Code's configuration is untraced (readiness says the same). */
export const CLAUDE_CODE_CONFIGURATION_UNTRACED = Object.freeze({ type: 'runtime.warning', payload: Object.freeze({
  code: 'claude_code_configuration_untraced',
  message: claudeCodeProviderFitted('Part of Claude Code\'s configuration fills in values the provider cannot see, so output protection is incomplete.') }) } as const);

/**
 * The warning a session's turn publishes for each reason output protection is incomplete for the instance (readiness names the
 * first), once per session, in the first turn that starts after it.
 */
export const CLAUDE_CODE_PROTECTION_WARNINGS: Readonly<Record<string, { readonly type: 'runtime.warning'; readonly payload: object }>> = Object.freeze({
  claude_code_configuration_untraced: CLAUDE_CODE_CONFIGURATION_UNTRACED,
  claude_code_mcp_status_unreported: Object.freeze({ type: 'runtime.warning', payload: Object.freeze({
    code: 'claude_code_mcp_status_unreported',
    message: claudeCodeProviderFitted('Claude Code did not report the MCP servers it loaded, so output protection is incomplete.') }) } as const),
  claude_code_mcp_fields_unreported: Object.freeze({ type: 'runtime.warning', payload: Object.freeze({
    code: 'claude_code_mcp_fields_unreported',
    message: claudeCodeProviderFitted('Claude Code\'s report leaves out part of an MCP server\'s configuration no file supplies, so output protection is incomplete.') }) } as const),
  claude_code_mcp_values_pending: Object.freeze({ type: 'runtime.warning', payload: Object.freeze({
    code: 'claude_code_mcp_values_pending',
    message: claudeCodeProviderFitted('Claude Code\'s stderr was released before its configuration report was read in full, so output protection is incomplete.') }) } as const),
  claude_code_stderr_hold_exceeded: Object.freeze({ type: 'runtime.warning', payload: Object.freeze({
    code: 'claude_code_stderr_hold_exceeded',
    message: claudeCodeProviderFitted('Claude Code wrote more stderr than is held before its configuration report, so output protection is incomplete.') }) } as const),
});

/** The reads of one opening or turn start. */
export interface ClaudeCodeLearningBudget {
  /** Starts `read` and waits until it returns, this budget (what its waits have spent so far) is spent, or `signal` aborts. */
  readonly wait: (read: ClaudeCodeLearningRead, signal?: AbortSignal) => Promise<ClaudeCodeLearningOutcome>;
  /** Whether any read under this budget did not finish: the caller warns once. */
  readonly unfinished: () => boolean;
}

export interface ClaudeCodeLearning {
  readonly budget: () => ClaudeCodeLearningBudget;
  /** Starts a read nothing waits for (a reload Claude reports); it resolves with how the read ended. */
  readonly refresh: (read: ClaudeCodeLearningRead) => Promise<'learned' | 'unfinished'>;
  /** Whether encrypted keys are still being opened, and how many background runs have started (a turn during which one does warns). */
  readonly keysPending: () => boolean;
  readonly keysStarted: () => number;
}

export function createClaudeCodeLearning(guard: ClaudeCodeCredentialGuard | undefined, boundMs = CLAUDE_CODE_CREDENTIAL_READ_MS,
  unlocker?: ClaudeCodeKeyUnlocker): ClaudeCodeLearning {
  let learning = 0;
  const locked = (block: string, passphrases: readonly string[]) => unlocker?.offer(block, passphrases);
  /** Both phases belong to this read. Only credential discovery can still offer keys or passphrases. */
  async function start(read: ClaudeCodeLearningRead, wait?: AbortSignal): Promise<boolean> {
    let complete = true;
    const unreadable = () => { complete = false; };
    const policies: Promise<void>[] = [];
    const trackPolicy = (policy: Promise<void>) => { policies.push(policy.catch(unreadable)); };
    learning += 1;
    try {
      const values = await Promise.resolve().then(() => read(unreadable, locked, (entries) => guard?.learn(entries), wait, trackPolicy));
      guard?.learn(values);
    } catch {
      unreadable();
    } finally {
      learning -= 1;
      if (learning === 0) unlocker?.run();
    }
    await Promise.all(policies);
    return complete;
  }

  return Object.freeze({
    budget(): ClaudeCodeLearningBudget {
      let spent = 0;
      let unfinished = false;
      return Object.freeze({
        async wait(read, signal) {
          if (!guard) return 'learned';
          if (signal?.aborted) return 'aborted';
          const started = Date.now();
          const waiting = new AbortController();
          const finished = start(read, waiting.signal);
          let timer: ReturnType<typeof setTimeout> | undefined;
          let onAbort: (() => void) | undefined;
          const outcome = await Promise.race([
            finished.then((complete) => (complete ? 'learned' as const : 'unfinished' as const)),
            new Promise<'unfinished'>((resolve) => { timer = setTimeout(resolve, Math.max(0, boundMs - spent), 'unfinished'); }),
            new Promise<'aborted'>((resolve) => {
              onAbort = () => resolve('aborted');
              signal?.addEventListener('abort', onAbort, { once: true });
            }),
          ]);
          clearTimeout(timer);
          spent += Date.now() - started;
          if (onAbort) signal?.removeEventListener('abort', onAbort);
          if (outcome === 'unfinished') unfinished = true;
          waiting.abort(outcome);
          return outcome;
        },
        unfinished: () => unfinished,
      } satisfies ClaudeCodeLearningBudget);
    },
    async refresh(read) {
      if (!guard) return 'learned';
      return (await start(read)) ? 'learned' : 'unfinished';
    },
    keysPending: () => unlocker?.pending() ?? false,
    keysStarted: () => unlocker?.started() ?? 0,
  } satisfies ClaudeCodeLearning);
}
