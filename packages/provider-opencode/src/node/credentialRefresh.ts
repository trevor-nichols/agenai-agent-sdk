// ------------------------------------------------------------------------------------------------
//                credentialRefresh.ts - One OpenCode process's change notices and unfinished reads (item 6) - Dependencies: credentials, eventRouter, nativeServer
// ------------------------------------------------------------------------------------------------

import type { OpenCodeCredentialGuard } from './credentials.js';
import { OPENCODE_CREDENTIALS_UNFINISHED, OPENCODE_KEYS_PENDING_SIGNAL, type OpenCodeEventRouter } from './eventRouter.js';
import type { OpenCodeServer } from './nativeServer.js';
import { createOpenCodeReadBudget, openCodeBudgetedClient } from './readBudget.js';
import { OPENCODE_SAVED_ACCOUNTS_ROUTE } from './savedAccounts.js';
import { readOpenCodeCredentialRoute, readOpenCodeSavedAccounts } from './serverHandshake.js';

/**
 * The reads that teach the credential set for one OpenCode process, each wait scoped to it (`scope`, passed to its
 * launch): its held output ends only its own waits, and only its own unfinished reads are told to its turns.
 */
export function createOpenCodeCredentialRefresh(credentials: OpenCodeCredentialGuard, started: Promise<Pick<OpenCodeServer, 'client' | 'closed' | 'requestTimeoutMs'>>) {
  const scope = {};
  return Object.freeze({
    scope,
    refreshed: () => credentials.refreshed(),
    overflowed: () => credentials.expire(scope),
    /**
     * OpenCode said `route` changed, possibly while the server still starts, or a turn begins (its saved accounts): the
     * read holds output from this moment, and its attempts share one budget. One that failed did not finish; one canceled
     * with its server is no failure.
     */
    refreshRoute(route: string): Promise<void> {
      if (route === '/api/integration') credentials.observeCatalogChanged();
      const read = credentials.holding(scope);
      return started.then((server) => {
        read.sending();
        const client = openCodeBudgetedClient(server.client, createOpenCodeReadBudget(server.requestTimeoutMs));
        if (route === OPENCODE_SAVED_ACCOUNTS_ROUTE) return readOpenCodeSavedAccounts(client, credentials, server.closed).then((result) => result !== false);
        let complete = true;
        return readOpenCodeCredentialRoute(client, route, server.closed, (learned) => { complete = learned; }).then((result) => result !== false && complete);
      }, () => undefined).then((finished) => { read.done(finished !== false); });
    },
    /**
     * A read that did not finish is told to the turn its output belongs to; one at the start, to the session's first turn.
     * Key attempts that begin, or that a bound cut short, are told to the turn running now, whichever server learned the key.
     */
    tell: (router: Pick<OpenCodeEventRouter, 'notice'>) => {
      const late = credentials.whenRefreshLate((scoped) => {
        if (scoped === scope) router.notice(OPENCODE_CREDENTIALS_UNFINISHED);
      });
      const pending = credentials.whenKeysPending(() => router.notice(OPENCODE_KEYS_PENDING_SIGNAL, true));
      return () => {
        late();
        pending();
      };
    },
  });
}
