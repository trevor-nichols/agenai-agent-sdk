// ------------------------------------------------------------------------------------------------
//                nonStringCredentials.test.ts - Non-string credentials the SDK converts and sends
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { CursorProviderDiagnostic, CursorProviderOptions } from '../src/node/index.js';
import { collect, events, open, turn } from './support.js';
import { local } from './support/installed.js';

type Server = NonNullable<CursorProviderOptions['mcpServers']>[string];
const base = 'http://127.0.0.1:1/mcp';
const id = 'fixture-client';
const numeric = 1234567890123456;
const text = String(numeric);

async function installedText(t: TestContext, input: string, options: CursorProviderOptions) {
  const app = await local(t, async (send) => { await send({ type: 'text-delta', text: input }); });
  const diagnostics: CursorProviderDiagnostic[] = [];
  const { instance, registry } = await open({ settingSources: [], ...options, sdk: app.sdk,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
  try {
    const session = await instance.adapter.createSession(app.input);
    const rows = events(await collect(session.startTurn(turn).outputs));
    assert.equal(app.sent.length, 1);
    assert(!diagnostics.some(({ reasonCode }) => reasonCode === 'cursor_credential_discovery_timeout'));
    assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
    return rows.flatMap((row) => row.type === 'content.delta' && row.payload.streamKind === 'assistant_text' ? [row.payload.delta] : []).join('');
  } finally { await registry.dispose(); }
}

// Each server carries the value the SDK sends; the string row is the positive control.
const cases = [
  { label: 'credential-named inline header', server: (value: unknown) => ({ url: base, headers: { 'X-Api-Key': value } }),
    input: 'Key <' + text + '>.', expected: 'Key <[REDACTED]>.' },
  { label: 'credential-named inline stdio environment entry', server: (value: unknown) => ({ command: 'fixture-only', env: { FIXTURE_TOKEN: value } }),
    input: 'Env <' + text + '>.', expected: 'Env <[REDACTED]>.' },
  { label: 'inline OAuth client secret', server: (value: unknown) => ({ url: base, auth: { CLIENT_ID: id, CLIENT_SECRET: value } }),
    input: 'Raw <' + text + '>. Basic <' + btoa(id + ':' + text) + '>.', expected: 'Raw <[REDACTED]>. Basic <[REDACTED]>.' },
] as const;

for (const [kind, value] of [['string', text], ['number', numeric]] as const) {
  test('API key option as a ' + kind, async (t) => {
    const options = { credentials: { apiKey: value as unknown as string } };
    assert.equal(await installedText(t, 'Key <' + text + '>.', options), 'Key <[REDACTED]>.');
  });
}

const query = 'test-value-0000-query';
for (const [kind, value] of [['string', base + '?token=' + query], ['URL object', new URL(base + '?token=' + query)]] as const) {
  test('inline URL with a credential query as a ' + kind, async (t) => {
    const options = { mcpServers: { relay: { url: value } as unknown as Server } };
    assert.equal(await installedText(t, 'Query <' + query + '>.', options), 'Query <[REDACTED]>.');
  });
}

for (const { label, server, input, expected } of cases) {
  for (const [kind, value] of [['string', text], ['number', numeric]] as const) {
    test(label + ' as a ' + kind, async (t) => {
      const options = { mcpServers: { relay: server(value) as unknown as Server } };
      assert.equal(await installedText(t, input, options), expected);
    });
  }
}
