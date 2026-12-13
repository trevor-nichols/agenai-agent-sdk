// ------------------------------------------------------------------------------------------------
//                credentialRoutes.ts - Run public probes with exactly one planted credential source
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { AgentProviderAuthentication } from '@agen-ai/agent-runtime';
import type { CursorProviderOptions, CursorSdkModule } from '../../src/node/index.js';
import { collect, fakeKey, open } from '../support.js';

export const routes = [
  'option', 'environment', 'inherited-environment', 'mcp-authorization',
  'mcp-alternate-header', 'mcp-stdio-env', 'browser-login', 'declared',
] as const;
export type Route = typeof routes[number];

export async function withCredentialOptions<T>(route: Route | 'none', sdk: CursorSdkModule, observer: (
  options: CursorProviderOptions, signIn: (auth: AgentProviderAuthentication) => Promise<void>,
) => Promise<T>, overrides: CursorProviderOptions = {}) {
  const unrelated = { apiKey: 'CURSOR_OTHER_FIXTURE_KEY_NEVER_REAL' };
  const environment = process.env.CURSOR_API_KEY;
  if (route === 'environment' || route === 'inherited-environment') process.env.CURSOR_API_KEY = fakeKey;
  else delete process.env.CURSOR_API_KEY;
  const routesOptions: Record<Route | 'none', CursorProviderOptions> = {
    none: { credentials: 'harness-login' },
    option: { credentials: { apiKey: fakeKey } },
    environment: { credentials: 'harness-login' },
    'inherited-environment': { credentials: unrelated },
    'mcp-authorization': { credentials: unrelated, mcpServers: {
      fixture: { url: 'https://example.invalid/mcp', headers: { Authorization: `Bearer ${fakeKey}` } },
    } },
    'mcp-alternate-header': { credentials: unrelated, mcpServers: {
      fixture: { url: 'https://example.invalid/mcp', headers: { 'X-Api-Key': `Basic ${fakeKey}` } },
    } },
    'mcp-stdio-env': { credentials: unrelated, mcpServers: {
      fixture: { command: 'mcp-remote', env: { AUTH_HEADER: `Bearer ${fakeKey}` } },
    } },
    'browser-login': { credentials: 'harness-login' },
    declared: { credentials: unrelated, extraSecretValues: [fakeKey] },
  };
  let signedIn = false;
  const port = route === 'browser-login' ? {
    ...sdk, Cursor: { ...sdk.Cursor, auth: {
      async status() { return signedIn ? { status: 'logged-in' as const, backendUrl: 'https://api2.cursor.sh' } : { status: 'logged-out' as const }; },
      async login() { signedIn = true; return { apiKey: fakeKey, apiKeyExpiresAtMs: Date.now() + 60_000 }; },
      async logout() { signedIn = false; },
    } },
  } : sdk;
  try {
    // This matrix plants one credential source. A file-source probe supplies its own settings.
    return await observer({ settingSources: [], ...routesOptions[route], ...overrides, sdk: async () => port }, async (auth) => {
      if (route !== 'browser-login') return;
      if (auth.kind !== 'supported') throw new Error('Missing browser login.');
      const output = await collect(auth.start({ attemptId: 'fixture:matrix-login', flow: 'browser' }));
      assert.equal(output[0]?.kind === 'authentication' && output[0].progress.status, 'completed');
    });
  } finally {
    if (environment === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = environment;
  }
}

export function withCredentialRoute<T>(route: Route | 'none', sdk: CursorSdkModule,
  observer: (driver: Awaited<ReturnType<typeof open>>) => Promise<T>, options: CursorProviderOptions = {}) {
  return withCredentialOptions(route, sdk, async (credentialOptions, signIn) => {
    const app = await open(credentialOptions);
    try {
      await signIn(app.instance.adapter.authentication);
      return await observer(app);
    } finally { await app.registry.dispose(); }
  }, options);
}
