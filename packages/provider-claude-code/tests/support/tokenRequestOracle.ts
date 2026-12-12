// ------------------------------------------------------------------------------------------------
//                tokenRequestOracle.ts - What the MCP SDK sends for a client and a refresh token, recorded in process
// ------------------------------------------------------------------------------------------------
// The declared @modelcontextprotocol/sdk builds an OAuth refresh request, choosing the client's authentication by the
// server's metadata as Claude Code's bundled copy does (ms001-lead-evidence.md, C1), and hands it to a fetch this
// module supplies, which records the request and answers a token. Nothing leaves the process.

import { refreshAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';

export interface SentTokenRequest {
  /** The `Authorization: Basic` token, when the client authenticated that way. */
  readonly basic?: string;
  /** Each body field as the request writes it (form-encoded). */
  readonly fields: ReadonlyMap<string, string>;
}

const ISSUER = 'https://as.example.invalid';

/** The refresh request for `client`, against a server listing `methods`; undefined when the SDK refuses to build it (btoa throws). */
export async function sentTokenRequest(client: Readonly<{ client_id: string; client_secret?: string }>, refreshToken: string,
  methods: readonly string[]): Promise<SentTokenRequest | undefined> {
  let sent: { headers: Headers; body: string } | undefined;
  const fetchFn = async (_url: string | URL, init?: RequestInit) => {
    sent = { headers: new Headers(init?.headers), body: String(init?.body) };
    return new Response(JSON.stringify({ access_token: 'fixture-access', token_type: 'bearer' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await refreshAuthorization(new URL(ISSUER), {
      metadata: { issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, response_types_supported: ['code'],
        token_endpoint_auth_methods_supported: [...methods] },
      clientInformation: { ...client }, refreshToken, fetchFn,
    });
  } catch {
    return undefined;
  }
  const authorization = sent!.headers.get('authorization');
  const fields = new Map(sent!.body.split('&').map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)] as const));
  return { ...(authorization ? { basic: authorization.replace(/^Basic /u, '') } : {}), fields };
}
