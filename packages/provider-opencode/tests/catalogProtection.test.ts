// ------------------------------------------------------------------------------------------------
//                catalogProtection.test.ts - Readiness never calls protection complete before a changed catalog is read (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { expectedOutputProtection } from './support/outputProtection.js';

const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_catalog_changed', ordinal: 0 };

for (const [name, failing] of [['read again', false], ['not read again (every read after the first fails)', true]] as const) {
  test(`a catalog OpenCode says changed (integration.updated) and the provider has ${name}: readiness reports protection accordingly`,
    { timeout: 60_000 }, async () => {
      let reads = 0;
      const fetch: typeof globalThis.fetch = async (url, init) => {
        if (!new URL(String(url)).pathname.endsWith('/api/integration') || (reads += 1) === 1 || !failing) return globalThis.fetch(url, init);
        return new Response(JSON.stringify({ _tag: 'ServiceUnavailableError' }), { status: 503, headers: { 'content-type': 'application/json' } });
      };
      const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
        { event: { type: 'integration.updated', data: { integrationID: 'anthropic' } } },
        { event: { type: 'session.text.started', data: message } },
        { event: { type: 'session.text.ended', data: { ...message, text: 'done' } } },
      ])] }, { options: { fetch } });
      try {
        await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
        assert.ok(reads >= 2, 'the provider read the catalog again after OpenCode said it changed');
        const readiness = await harness.checkReadiness();
        assert.deepEqual((readiness.diagnostics as { data?: { outputProtection?: unknown } }).data?.outputProtection,
          failing ? expectedOutputProtection('sign_in_routes_unread') : expectedOutputProtection());
      } finally {
        await harness.dispose();
      }
    });
}
