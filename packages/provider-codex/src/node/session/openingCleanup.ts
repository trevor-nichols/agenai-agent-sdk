// ------------------------------------------------------------------------------------------------
//                openingCleanup.ts - A failed session opening releases its Codex process or says it could not
// ------------------------------------------------------------------------------------------------

import { parseAgentProviderKey } from '@agen-ai/agent-protocol';
import { AgentProviderSessionCleanupError } from '@agen-ai/agent-runtime';

const PROVIDER_KEY = parseAgentProviderKey('codex');

/**
 * Closes what a failed opening started, then rethrows its failure. When the close fails too, the
 * Codex process may still run, so the opening throws the runtime's cleanup error, whose retry closes it.
 */
export async function failOpening(error: unknown, close: () => Promise<void>): Promise<never> {
  try {
    await close();
  } catch (cleanupError) {
    // A failure that already carries a retry keeps it: the retry closes both.
    const retryCleanup = error instanceof AgentProviderSessionCleanupError
      ? async () => { await close(); await error.retryCleanup(); }
      : close;
    throw new AgentProviderSessionCleanupError({ providerKey: PROVIDER_KEY, errors: [error, cleanupError], retryCleanup });
  }
  throw error;
}
