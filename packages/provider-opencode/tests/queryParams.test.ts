// ------------------------------------------------------------------------------------------------
//                queryParams.test.ts - The query parameters OpenAI's, Azure's and Venice's loaders send, judged like headers (item 6, round 22 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const KEY = 'literal-query-key-0000';
const VERSION = '2026-11-01-preview';
const SAS = 'substituted-sas-token-0000';
const AZURE_VERSION = 'substituted-version-0000';

/**
 * The reviewer's OpenAI query key beside its version twin, as 1.x wrote it; and Azure's, in OpenCode 2's own shape so an
 * attached server's report holds each reference at its position, substituted from variables whose names say nothing.
 */
const written = {
  provider: { openai: { options: { queryParams: { 'api-key': KEY, 'api-version': VERSION } } } },
  providers: { azure: { settings: { resourceName: 'corp-resource', queryParams: { 'x-sas-token': '{env:AZ_QUERY_A}', 'api-version': '{env:AZ_QUERY_B}' } } } },
};
const reported = { providers: {
  openai: { settings: { queryParams: { 'api-key': KEY, 'api-version': VERSION } } },
  azure: { settings: { resourceName: 'corp-resource', queryParams: { 'x-sas-token': SAS, 'api-version': AZURE_VERSION } } },
} };

test('a query parameter OpenCode sends is judged like a header, written or substituted, spawned and attached: a credential term is a '
  + 'secret, the api-version twin stays ordinary', async () => {
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(reported),
    env: { OPENCODE_CONFIG_CONTENT: '{}', AZ_QUERY_A: SAS, AZ_QUERY_B: AZURE_VERSION } });
  try {
    for (const mode of ['spawn', 'attach'] as const) {
      const guard = await openCodeGuardAfter(scene, mode);
      assert.equal(guard.redact(`POST /v1/responses?api-key=${KEY}&api-version=${VERSION}`), `POST /v1/responses?api-key=[REDACTED]&api-version=${VERSION}`, mode);
      assert.equal(guard.redact(`?x-sas-token=${SAS}&api-version=${AZURE_VERSION}`), `?x-sas-token=[REDACTED]&api-version=${AZURE_VERSION}`, mode);
      assert.deepEqual(guard.protection(), mode === 'spawn' ? { status: 'complete' } : { status: 'incomplete', reasons: ['ambient_credentials_untraced'] }, mode);
    }
  } finally {
    scene.dispose();
  }
});
