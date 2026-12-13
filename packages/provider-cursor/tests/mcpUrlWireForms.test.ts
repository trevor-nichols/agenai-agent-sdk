// ------------------------------------------------------------------------------------------------
//                mcpUrlWireForms.test.ts - Credential spellings sent to MCP URLs
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { cursorMcpAuthStoreCredentials } from '../src/node/mcpAuthStore.js';
import { inlineCursorMcpCredentials } from '../src/node/mcpCredentials.js';

test('Latin-1 MCP URLs keep their credential wire forms after URL.canParse warms up', async (t) => {
  // Node 22 can reject a valid Latin-1 URL once it optimizes URL.canParse.
  for (let round = 0; round < 200_000; round++) URL.canParse(round % 2 ? 'https://example.invalid/' : 'not a url');
  const valid = 'https://tëst.example.invalid/x';
  const invalid = '/x';
  const clientId = 'fixture-client';
  const clientSecret = 'fixture-secret/+';
  const basic = btoa(`${clientId}:${clientSecret}`);
  const body = 'fixture-secret%2F%2B';

  await t.test('configured OAuth client', () => {
    const wireForms = (url: string) => inlineCursorMcpCredentials({
      relay: { url, auth: { CLIENT_ID: clientId, CLIENT_SECRET: clientSecret } },
    }).spellings.map(({ value }) => value);
    assert.deepEqual(wireForms(valid), [body, basic]);
    assert.deepEqual(wireForms(invalid), []);
  });

  await t.test('normalized HTTP header', () => {
    const header = '\u00a0fixture-header-token\u00a0';
    const wireForms = (url: string) => inlineCursorMcpCredentials({
      relay: { url, headers: { 'X-Fixture-Token': ` ${header} ` } },
    }).spellings.filter(({ value }) => value === header);
    assert.deepEqual(wireForms(valid), [{ value: header, wholeOnly: true }]);
    assert.deepEqual(wireForms(invalid), []);
  });

  await t.test('stored OAuth client', () => {
    const wireForms = (redirect: string) => cursorMcpAuthStoreCredentials({
      relay: { clientInfo: { client_id: clientId, client_secret: clientSecret, redirect_uris: [redirect] } },
    }).map(({ value }) => value).filter((value) => value === body || value === basic);
    assert.deepEqual(wireForms(valid), [body, basic]);
    assert.deepEqual(wireForms(invalid), []);
    assert.deepEqual(wireForms('javascript:alert(1)'), []);
  });
});
