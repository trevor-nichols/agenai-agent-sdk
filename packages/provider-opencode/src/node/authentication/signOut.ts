// ------------------------------------------------------------------------------------------------
//                signOut.ts - OpenCode's own sign-out, for the one integration this instance uses (D32)
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';
import type { AgentProviderOperationResult } from '@agen-ai/agent-runtime';

import type { OpenCodeDisplay } from '../displayText.js';
import { createOpenCodeReadBudget, openCodeBudgetedClient } from '../readBudget.js';
import type { OpenCodeSavedAccountsReads } from '../savedAccounts.js';
import type { OpenCodeServerConnection } from '../serverConnection.js';
import { readOpenCodeSavedAccounts } from '../serverHandshake.js';
import type { OpenCodeWriteCallers, OpenCodeWriteOwner } from '../joinedCalls.js';
import { openCodeAuthStore, type OpenCodeSignOutTarget } from './authStore.js';
import { readOpenCodeIntegrationAccounts, readOpenCodeIntegrations } from './connections.js';
import { resolveOpenCodeSignOutIntegration } from './signOutTarget.js';
import { readOpenCodeAuthenticationView, type OpenCodeAuthenticationView } from './view.js';

export interface OpenCodeSignOutInput {
  readonly connection: OpenCodeServerConnection;
  readonly directory: () => Promise<string>;
  readonly display: OpenCodeDisplay;
  /** Where the saved accounts read after the removals report: the instance's credential guard. */
  readonly credentials?: OpenCodeSavedAccountsReads;
  /** What OpenCode lists after the sign-out, for readiness and sign-in state. */
  readonly onListed: (view: OpenCodeAuthenticationView) => void;
}

const ACCEPTED = Object.freeze({ status: 'accepted' as const });
const COMPLETED = Object.freeze({ status: 'completed' as const });

function failed(code: string, message: string): AgentProviderOperationResult {
  const error: AgentError = { category: 'authentication', code, message, recovery: { kind: 'unknown' } };
  return Object.freeze({ status: 'failed' as const, error: Object.freeze(error) });
}

const UNDETERMINED = () => failed('opencode_sign_out_integration_undetermined',
  'OpenCode could not tell which provider this instance signs in to, so nothing was removed. Run `opencode auth logout` to choose the account.');
const UNRECOGNIZED = () => failed('opencode_sign_out_connection_unrecognized',
  'OpenCode lists a connection of a kind this provider does not know, so the sign-out could not be confirmed. Run `opencode auth logout` to remove it.');

/**
 * Removes the accounts OpenCode saved for this instance's integration, and no other, with OpenCode's own
 * `DELETE /api/credential/{id}` and the ids `GET /api/integration/{id}` lists, uncapped; the choice reads no key
 * material, and the saved accounts read again afterwards only teach the credential set.
 * Every sign-out goes through the auth store's owner: `failed` with nothing removed when the integration cannot be told
 * or OpenCode cannot be read before anything is removed; `completed` only once OpenCode lists no saved account for it,
 * and `failed` when the only connections left are of a kind the provider does not know; otherwise `accepted`, and
 * signing out again, from any instance on the store, retries that same integration.
 * Environment connections are the application's variables and stay.
 */
export function createOpenCodeSignOut(input: OpenCodeSignOutInput) {
  const store = openCodeAuthStore(input.connection.authStore);
  let runs = 0;

  // The sign-out is shared (`authStore.ts`): its reads and writes are no caller's, so no caller's abort reaches them.
  async function run(target: OpenCodeSignOutTarget, callers: OpenCodeWriteCallers): Promise<AgentProviderOperationResult> {
    const fresh = target.integrationId === undefined;
    let removing = false;
    const unsettled = (message: string) => (fresh && !removing ? failed('opencode_sign_out_unavailable', message) : ACCEPTED);
    runs += 1;
    let server;
    try {
      server = await input.connection.launcher(await input.directory(), `sign-out:${runs}`)({ onEvent: () => undefined });
    } catch {
      return unsettled('OpenCode could not be reached to sign out.');
    }
    try {
      // The integration list first: it waits for OpenCode's plugins, which the other reads rely on.
      const listed = await readOpenCodeIntegrations(server.client, input.display).catch(() => undefined);
      if (!listed) return unsettled('OpenCode did not list its accounts.');
      if (fresh) {
        const integrationId = await resolveOpenCodeSignOutIntegration(server.client, undefined).catch(() => undefined);
        if (!integrationId || !listed.integrations.includes(integrationId)) return UNDETERMINED();
        target.integrationId = integrationId;
      }
      const integrationId = target.integrationId!;
      const accounts = await readOpenCodeIntegrationAccounts(server.client, integrationId).catch(() => undefined);
      if (!accounts) return unsettled('OpenCode did not list the accounts to remove.');
      for (const account of accounts.accounts) {
        removing = true;
        // A removal sent is a receipt: its server stays until OpenCode answers it or exits, whoever stops it.
        const removal = server.client.request({ operation: 'credential.remove', method: 'DELETE', owner: callers,
          path: `/api/credential/${encodeURIComponent(account.id)}` }).catch(() => undefined);
        server.keep(removal);
        await removal;
      }
      const after = removing ? await readOpenCodeIntegrationAccounts(server.client, integrationId).catch(() => undefined) : accounts;
      // The saved accounts are read again, as at every change to them; the read never fails the sign-out.
      await readOpenCodeSavedAccounts(openCodeBudgetedClient(server.client, createOpenCodeReadBudget(server.requestTimeoutMs)), input.credentials,
        server.closed);
      const view = await readOpenCodeAuthenticationView(server.client, input.display).catch(() => undefined);
      if (view) input.onListed(view);
      if (after?.accounts.length !== 0) return ACCEPTED;
      return after.unrecognized === 0 ? COMPLETED : UNRECOGNIZED();
    } finally {
      await server.stop().catch(() => undefined);
    }
  }

  return (signal?: AbortSignal, cleanup?: OpenCodeWriteOwner) => store.signOut(run, signal, cleanup);
}
