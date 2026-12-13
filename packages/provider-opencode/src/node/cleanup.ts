// ------------------------------------------------------------------------------------------------
//                cleanup.ts - Failures that leave OpenCode running say so - Dependencies: agent-runtime
// ------------------------------------------------------------------------------------------------

import {
  AgentProviderSessionCleanupError,
  createAgentProviderSessionCleanupError,
  type AgentProviderSessionContext,
} from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../capabilities.js';
import { createOpenCodeCleanupOwner } from './cleanupOwner.js';
import { OpenCodeServerError } from './diagnostics.js';
import { openCodeOwed } from './owedWork.js';

/** OpenCode may hold a session this opening created: its answer to `session.create` was lost, so nothing binds it. */
export class OpenCodeUnboundSessionError extends Error {
  readonly reasonCode: string = 'opencode_session_create_unconfirmed';

  constructor(options?: ErrorOptions) {
    super('OpenCode may hold a session the opening created without answering which.', options);
    this.name = 'OpenCodeUnboundSessionError';
  }
}

/**
 * `cleanup` on the one cleanup owner (`cleanupOwner.ts`), waited for no longer than `deadlineMs`: one OpenCode holds (a
 * write it has yet to settle) goes on past it, and the retry returned joins it until it ends, then tries again.
 */
function boundedCleanup(cleanup: () => Promise<void>, deadlineMs?: number, owed: () => readonly string[] = () => []): Readonly<{ wait: Promise<void>; retry: () => Promise<void> }> {
  const owner = createOpenCodeCleanupOwner({ join: 'work', deadlineMs: () => deadlineMs, start: () => ({ done: cleanup() }),
    timeout: () => openCodeOwed(new OpenCodeServerError('opencode_cleanup_deadline_exceeded'), owed()) });
  return { wait: owner.attempt(), retry: () => owner.attempt() };
}

/** Rethrows `error` once `cleanup` succeeds; a failed cleanup becomes the runtime's cleanup error, which retries it. */
export async function rethrowAfterCleanup(error: unknown, cleanup: () => Promise<void>): Promise<never> {
  const { wait, retry } = boundedCleanup(cleanup);
  try {
    await wait;
  } catch (cleanupError) {
    throw new AgentProviderSessionCleanupError({ providerKey: OPENCODE_PROVIDER_KEY, errors: [error, cleanupError], retryCleanup: retry });
  }
  throw error;
}

/**
 * A failed opening throws a plain error only when nothing it started still runs and OpenCode holds no session it may
 * have created. Otherwise its cleanup error belongs to the opening's exact input, so the host owns the retry. Its caller
 * waits for the cleanup no longer than `deadlineMs`: one OpenCode holds (a write it has yet to settle) goes on, and a
 * retry joins it until it ends.
 */
export async function rethrowFailedOpening(
  error: unknown,
  dispose: () => Promise<void>,
  openingInput: AgentProviderSessionContext,
  deadlineMs?: number,
  /** The operations of the writes the opening still owes, which its deadline's failure names. */
  owed?: () => readonly string[],
): Promise<never> {
  const pending = error instanceof AgentProviderSessionCleanupError ? error : undefined;
  const cause: unknown = pending ? pending.errors[0] : error;
  const { wait, retry: cleanup } = boundedCleanup(async () => {
    await pending?.retryCleanup();
    await dispose();
  }, deadlineMs, owed);
  try {
    await wait;
  } catch (cleanupError) {
    throw createAgentProviderSessionCleanupError({ providerKey: OPENCODE_PROVIDER_KEY, errors: [cause, cleanupError], retryCleanup: cleanup, openingInput });
  }
  if (cause instanceof OpenCodeUnboundSessionError) {
    throw createAgentProviderSessionCleanupError({ providerKey: OPENCODE_PROVIDER_KEY, errors: [cause], retryCleanup: cleanup, openingInput });
  }
  throw cause;
}
