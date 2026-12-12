// ------------------------------------------------------------------------------------------------
//                credentialErrors.test.ts - An OpenCode error answer carrying a credential reaches the application replaced (D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION } from './support/harness.js';
import { assertNoCredential, PLANTED } from './support/planting.js';

test('OpenCode\'s error tag on a refused resume carries the credential: the error the application receives has it replaced', { timeout: 30_000 },
  async () => {
    // OpenCode no longer holds the session, and its declared error names its own tag.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if ((init?.method ?? 'GET') === 'GET' && url.pathname === `/api/session/${OPENCODE_TEST_SESSION}`) {
        return new Response(JSON.stringify({ _tag: `SessionNotFound_${PLANTED}`, sessionID: OPENCODE_TEST_SESSION, message: 'Session not found' }),
          { status: 404, headers: { 'content-type': 'application/json' } });
      }
      return globalThis.fetch(input, init);
    };
    const harness = await createOpenCodeHarness({ events: ['native-turn'], credentialValue: PLANTED },
      { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: PLANTED } } }, options: { fetch } });
    try {
      const error = await harness.resumeSession().then(() => undefined, (caught: unknown) => caught);
      assert.ok(error instanceof Error, 'the resume is refused');
      assert.match(inspect(error, { depth: 16 }), /SessionNotFound_\[REDACTED\]/u, 'the error keeps OpenCode\'s tag, credential replaced');
      assertNoCredential('resume error', error);
    } finally {
      await harness.dispose();
    }
  });
