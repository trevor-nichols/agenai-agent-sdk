// ------------------------------------------------------------------------------------------------
//                signOut.ts - Codex's own account/logout, one per Codex home at a time
// ------------------------------------------------------------------------------------------------

import type {
  AgentProviderAuthenticationSignOutInput,
  AgentProviderOperationResult,
} from '@agen-ai/agent-runtime';

import type { CodexCallWaiters } from '../client/joinedCall.js';
import { CodexAppServerRequestError } from '../client/contracts.js';
import { codexMethodUnoffered, codexUnsupportedError } from '../client/unoffered.js';
import type { CodexAppServerClient } from '../client.js';
import { withCodexDeadline } from '../deadline.js';
import { codexLoginError } from './attempts.js';
import type { CodexAuthenticationHomes, CodexHomeChange } from './homes.js';

export interface CreateCodexSignOutInput {
  readonly homes: Pick<CodexAuthenticationHomes, 'signOut'>;
  /** A started and initialized app-server process in the instance home. */
  readonly openClient: (signal: AbortSignal) => Promise<CodexAppServerClient>;
  /** A close that cannot stop Codex is reported by its process transport, never as the sign-out's result. */
  readonly closeClient: (client: CodexAppServerClient) => Promise<void>;
  /** How long to wait for the logout before beginning the bounded process close. */
  readonly logoutTimeoutMs: number;
  /** The instance's disposal callers: a logout the disposal took waits for them, never for its own work. */
  readonly disposalWaiters?: Pick<CodexCallWaiters, 'state'>;
}

const FAILED: AgentProviderOperationResult = Object.freeze({
  status: 'failed',
  error: codexLoginError('codex_logout_failed', 'Codex could not sign out.'),
});
const UNSUPPORTED: AgentProviderOperationResult = Object.freeze({
  status: 'failed',
  error: codexUnsupportedError('codex_logout_unsupported', 'The running Codex does not offer account/logout.'),
});

/** Why a login or sign-out cannot change a Codex home that another one is changing. */
export function codexHomeHeldMessage(by: CodexHomeChange, change: CodexHomeChange): string {
  if (by === 'logout') return 'Codex is signing out.';
  return change === 'login' ? 'Another Codex login is in progress.' : 'Codex cannot sign out while a login is in progress.';
}

export function createCodexSignOut(input: CreateCodexSignOutInput) {
  let started: Promise<AgentProviderOperationResult> | undefined;
  let current: CodexAppServerClient | undefined;
  let ownership: CodexCallWaiters<'logout'> | undefined;

  async function run(waiters: CodexCallWaiters<'logout'>): Promise<AgentProviderOperationResult> {
    let client: CodexAppServerClient;
    try {
      client = await input.openClient(new AbortController().signal);
    } catch {
      return FAILED;
    }
    current = client;
    let result: AgentProviderOperationResult = { status: 'accepted' };
    let unreceived: (() => void) | undefined;
    await withCodexDeadline(input.logoutTimeoutMs, (signal) => {
      const onSettledDuringWait = (report: () => void) => { unreceived = report; };
      const receipt = client.logoutAccount({ signal, waiters, keepOnceSent: true, onSettledDuringWait }).then(
        () => { result = { status: 'completed' }; },
        (error: unknown) => {
          if (codexMethodUnoffered(error, 'account/logout')) result = UNSUPPORTED;
          else if (error instanceof CodexAppServerRequestError) result = FAILED;
        },
      );
      return waiters.observe(receipt, signal, undefined);
    });
    await input.closeClient(client).catch(() => undefined);
    current = undefined;
    // Codex answered while a caller waited; if every caller left during the close, none receives this receipt.
    if (waiters.departedOnItsOwn()) unreceived?.();
    return result;
  }

  return Object.freeze({
    /**
     * Sign-outs on the same home, through any instance, join the first, which no caller's signal carries. Each caller's
     * signal bounds only its own wait: once the logout has been or will be sent, an abort's result is `accepted`.
     */
    signOut(request: AgentProviderAuthenticationSignOutInput = {}): Promise<AgentProviderOperationResult> {
      request.signal?.throwIfAborted();
      const joined = input.homes.signOut((waiters) => {
        ownership = waiters;
        started = run(waiters).finally(() => { ownership = undefined; });
        return started;
      }, request.signal);
      if (joined === 'held') {
        return Promise.resolve({
          status: 'failed',
          error: codexLoginError('codex_login_in_progress', codexHomeHeldMessage('login', 'logout')),
        });
      }
      return joined;
    },
    /**
     * Ends a sign-out this instance started; a lost answer leaves it unconfirmed for every caller that joined it. The
     * disposal joins the logout as its own cleanup: while one of its callers waits it receives the answer of a caller who
     * leaves after, never the report owed to one who had already left.
     */
    async dispose(): Promise<void> {
      const leave = ownership?.joinCleanup(input.disposalWaiters);
      try {
        const client = current;
        if (client) await input.closeClient(client).catch(() => undefined);
        await started;
      } finally {
        leave?.();
      }
    },
  });
}
