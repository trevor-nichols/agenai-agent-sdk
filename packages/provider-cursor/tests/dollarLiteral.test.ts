// ------------------------------------------------------------------------------------------------
//                dollarLiteral.test.ts - A literal secret shaped like a bare $NAME stays protected
// ------------------------------------------------------------------------------------------------
// Cursor never expands a bare $NAME, in any source, so a value such as `$Summer2024` is sent as
// written: it is the password the MCP server receives.

import assert from 'node:assert/strict';
import test from 'node:test';
import type { CursorProviderOptions } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';

async function published(text: string, mcpServers: CursorProviderOptions['mcpServers']) {
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [{ source: 'delta', payload: { type: 'text-delta', text } }] });
  const { registry, instance } = await open({ settingSources: [], mcpServers, sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    return events(await collect(session.startTurn(turn).outputs)).flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
  } finally { await registry.dispose(); }
}

test('a literal password shaped like $NAME under a credential-term name is protected', async () => {
  const url = 'https://example.invalid/mcp';
  for (const [label, servers, secret] of [
    ['stdio env DB_PASSWORD', { db: { command: 'mcp-postgres', env: { DB_PASSWORD: '$Summer2024' } } }, '$Summer2024'],
    ['header X-Api-Key', { relay: { url, headers: { 'X-Api-Key': '$k3yAbcdef0123456789' } } }, '$k3yAbcdef0123456789'],
    ['OAuth CLIENT_SECRET', { relay: { url, auth: { CLIENT_ID: 'fixture-client', CLIENT_SECRET: '$Summer2024' } } }, '$Summer2024'],
  ] as const) {
    assert.equal(await published(`config: ${secret}\n`, servers as CursorProviderOptions['mcpServers']), 'config: [REDACTED]\n', label);
  }
});
