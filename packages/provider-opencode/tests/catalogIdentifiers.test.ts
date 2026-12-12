// ------------------------------------------------------------------------------------------------
//                catalogIdentifiers.test.ts - Option ids that carry credentials are OpenCode's own, verbatim and choosable (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeHarness, openCodeSelectedConfiguration, openCodeTurn, runOpenCodeTurn } from './support/harness.js';
import { assertNoCredential, plantingFetch } from './support/planting.js';

const FIRST = 'sk-test-first-0000-fake';
const SECOND = 'sk-ant-second-0000-fake';

/** OpenCode lists two models whose ids differ only in which credential they carry, and one carrying it first. */
const fetch = plantingFetch((path, body) => {
  if (!path.endsWith('/api/model')) return body;
  const listed = (body as { data: Record<string, unknown>[] }).data;
  const model = listed[0]!;
  return { ...(body as object), data: [...listed, { ...model, id: `zeta-${FIRST}` }, { ...model, id: `zeta-${SECOND}` }, { ...model, id: `${FIRST}-alpha` }] };
});

test('a catalog whose option ids carry credentials publishes them verbatim, each choosable, and replaces the credential only in its labels',
  { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: ['native-turn'], credentialValue: FIRST },
      { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: FIRST, ANTHROPIC_API_KEY: SECOND } } }, options: { fetch } });
    try {
      const catalog = await harness.instance.configuration!.listConfiguration();
      const field = catalog.fields.find((candidate) => candidate.key === 'model');
      assert.ok(field?.fieldKind === 'single_select');
      const planted = field.options.filter((option) => option.optionId.includes('-fake'));
      assert.deepEqual(planted.map((option) => option.optionId).sort(), [`${FIRST}-alpha`, `zeta-${FIRST}`, `zeta-${SECOND}`].map((id) => `openai/${id}`).sort(),
        'every listed model is offered by OpenCode\'s own id');
      assertNoCredential('option labels', planted.map((option) => [option.label, option.description]), FIRST);
      assertNoCredential('option labels', planted.map((option) => [option.label, option.description]), SECOND);
      const chosen = planted.find((option) => option.optionId.endsWith(`zeta-${SECOND}`))!.optionId;
      const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: chosen }]));
      await runOpenCodeTurn(session, openCodeTurn('Work'), (request) => request.requestKind === 'approval'
        ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'once' as never } : 'skip');
      const written = harness.requests().filter((entry) => entry.kind === 'request' && entry.method === 'POST' && String(entry.path).endsWith('/model'))
        .map((entry) => (entry.body as { model?: { id?: string } } | undefined)?.model?.id);
      assert.deepEqual(written, [`zeta-${SECOND}`], 'OpenCode receives the model the application chose');
    } finally {
      await harness.dispose();
    }
  });
