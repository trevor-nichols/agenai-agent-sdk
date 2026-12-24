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
import { openCodeAuthStore, type OpenCodeSignOutTarget, type SignOutDispatch } from './authStore.js';
import { readOpenCodeIntegrationAccounts, readOpenCodeIntegrations, type OpenCodeAccountIdentity } from './connections.js';
import { resolveOpenCodeSignOutIntegration } from './signOutTarget.js';
import { readOpenCodeAuthenticationView, type OpenCodeAuthenticationView } from './view.js';

export interface OpenCodeSignOutInput {
  readonly connection: OpenCodeServerConnection;
  readonly directory: () => Promise<string>;
  readonly display: OpenCodeDisplay;
  readonly selected: () => OpenCodeAccountIdentity | undefined;
  /** Where the saved accounts read after the removals report: the instance's credential guard. */
  readonly credentials?: OpenCodeSavedAccountsReads;
  /** Observed accounts after sign-out, or undefined when OpenCode contradicts the cached selection. */
  readonly onListed: (view: OpenCodeAuthenticationView | undefined) => void;
}

const ACCEPTED = Object.freeze({ status: 'accepted' as const });
const COMPLETED = Object.freeze({ status: 'completed' as const });

function failed(code: string, message: string): AgentProviderOperationResult {
  const error: AgentError = { category: 'authentication', code, message, recovery: { kind: 'unknown' } };
  return Object.freeze({ status: 'failed' as const, error: Object.freeze(error) });
}

const UNDETERMINED = () => failed('opencode_sign_out_integration_undetermined',
  'OpenCode could not tell which provider this instance signs in to, so nothing was removed. Run `opencode auth logout` to choose the account.');
const AMBIGUOUS = () => failed('opencode_sign_out_account_ambiguous',
  'OpenCode could not identify one account to remove. Run `opencode auth logout` to choose the account.');
const UNRECOGNIZED = () => failed('opencode_sign_out_connection_unrecognized',
  'OpenCode lists a connection of a kind this provider does not know, so the sign-out could not be confirmed. Run `opencode auth logout` to remove it.');

/**
 * Remove only the account this instance signed in, or the unique saved account of its model integration.
 * An uncertain write keeps the integration, credential id and method in the auth store across retries.
 * Environment connections are the application's variables and stay.
 */
export function createOpenCodeSignOut(input: OpenCodeSignOutInput) {
  const store = openCodeAuthStore(input.connection.authStore);
  let runs = 0;

  // The sign-out is shared (`authStore.ts`): its reads and writes are no caller's, so no caller's abort reaches them.
  async function run(target: OpenCodeSignOutTarget, callers: OpenCodeWriteCallers): Promise<AgentProviderOperationResult> {
    const fresh = target.account === undefined;
    // Even if no removal is safe, conflicting native observations supersede every cached account view.
    const conflict = (failure: () => AgentProviderOperationResult) => {
      input.onListed(undefined);
      return fresh ? failure() : ACCEPTED;
    };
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
      const selected = target.account ?? input.selected();
      const integrationId = selected?.integrationId ?? await resolveOpenCodeSignOutIntegration(server.client, undefined).catch(() => undefined);
      if (!integrationId || listed.integrations.filter((id) => id === integrationId).length !== 1) {
        return conflict(UNDETERMINED);
      }
      const accounts = await readOpenCodeIntegrationAccounts(server.client, integrationId).catch(() => undefined);
      if (!accounts) return unsettled('OpenCode did not list the accounts to remove.');
      if (accounts.unrecognized) return conflict(UNRECOGNIZED);
      const matches = accounts.accounts.filter((account) => !selected || account.id === selected.credentialId);
      if (matches.length > 1) return conflict(AMBIGUOUS);
      const [account] = matches;
      if (account) {
        if (!account.method || (selected && account.method !== selected.method)) return conflict(AMBIGUOUS);
        // A lookup can outlive every application caller. Teardown waits for it but cannot authorize deletion.
        if (!callers.hasWaitingCaller()) return unsettled('Sign-out stopped before OpenCode could remove an account.');
        target.account ??= { integrationId, credentialId: account.id, method: account.method };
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
      const view = await readOpenCodeAuthenticationView(server.client, input.display, undefined, input.selected()).catch(() => undefined);
      input.onListed(view);
      if (!after || after.accounts.some((entry) => entry.id === account?.id)) return ACCEPTED;
      return after.unrecognized === 0 ? COMPLETED : ACCEPTED;
    } finally {
      await server.stop().catch(() => undefined);
    }
  }

  const operation = { run, selected: input.selected };
  return (signal?: AbortSignal, cleanup?: OpenCodeWriteOwner): SignOutDispatch => store.signOut(operation, signal, cleanup);
}
