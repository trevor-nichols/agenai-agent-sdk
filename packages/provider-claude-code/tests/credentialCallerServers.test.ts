// ------------------------------------------------------------------------------------------------
//                credentialCallerServers.test.ts - The MCP servers an application hands Claude Code, paired with stored secrets (K-L1, K-L2)
// ------------------------------------------------------------------------------------------------
// An application's `mcpServers` may name a remote server's OAuth client, whose secret Claude Code keeps in its secure storage
// under the server's key. Claude sends that pair from its first connection, before it reports what it loaded, and whether or not
// it ever reports: a fresh driver whose status read fails, and Claude's stderr before the handshake, over a real SDK and a
// scripted peer (realPeer.ts).

import test from 'node:test';

import { writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { assertSpellings, assertStartupStderr, FAILED_STATUS, sdkSpellings, storeKey, xaaBasic } from './support/tokenRequestStores.js';

const INLINE = { type: 'http', url: 'https://inline.example.invalid/mcp', id: 'inline client+1', secret: 'test-value-0016+/ =%&é-inline' };
const PARTNER = { type: 'http', url: 'https://partner.example.invalid/mcp', id: 'partner-client-0017' };
const SERVERS = {
  atlas: { type: INLINE.type, url: INLINE.url, oauth: { clientId: INLINE.id, xaa: true } },
  partner: { type: PARTNER.type, url: PARTNER.url, oauth: { clientId: PARTNER.id } },
} as never;
const STORAGE = { '.claude/.credentials.json': { mcpOAuthClientConfig: { [storeKey('atlas', INLINE)]: { clientSecret: INLINE.secret } } } };

async function spellings() {
  const sdk = await sdkSpellings(INLINE.id, INLINE.secret);
  return { hidden: [sdk.basic!, xaaBasic(INLINE.id, INLINE.secret), sdk.secret],
    shown: [btoa(`${PARTNER.id}:${INLINE.secret}`), xaaBasic(PARTNER.id, INLINE.secret)] };
}

test('a caller\'s server\'s client ID is paired with its stored secret when Claude Code\'s status read fails', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, STORAGE);
  const { hidden, shown } = await spellings();
  await assertSpellings(t, home, `atlas at ${INLINE.url} as ${INLINE.id}, partner as ${PARTNER.id}`, hidden, shown, { sdk: FAILED_STATUS },
    { mcpServers: SERVERS });
});

test('a caller\'s server\'s pair is replaced in what Claude Code writes to stderr before the handshake', { timeout: 60_000 }, async (t) => {
  const { hidden, shown } = await spellings();
  await assertStartupStderr(t, STORAGE, { mcpServers: SERVERS }, hidden, shown);
});
