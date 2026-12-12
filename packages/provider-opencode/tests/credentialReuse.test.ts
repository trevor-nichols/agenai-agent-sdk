// ------------------------------------------------------------------------------------------------
//                credentialReuse.test.ts - Text read before a credential was known is replaced at every later use (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';

import { openCodeRecordingPath } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeSelectedConfiguration } from './support/harness.js';
import { assertNoCredential, plantingFetch } from './support/planting.js';

const LATER = 'sk-learned-later-0000-fake';

/** OpenCode's configuration names `LATER` only once `known` is set; its skill and login method carry it all along. */
function learningLater() {
  const state = { known: false };
  const fetch = plantingFetch((path, body) => {
    if (path.endsWith('/api/config')) return state.known ? [{ type: 'document', info: { providers: { corp: { settings: { apiKey: LATER } } } } }] : body;
    if (path.endsWith('/api/skill')) {
      const listed = (body as { data?: unknown[] }).data ?? [];
      const first = listed[0] as Record<string, unknown>;
      return { ...(body as object), data: [...listed, { ...first, id: 'probe', name: 'probe', description: `Uses ${LATER} for its calls` }] };
    }
    return body;
  });
  return { state, fetch };
}

test('environment text a display policy saw before the credential was known is replaced once it is', { timeout: 30_000 }, async () => {
  const { state, fetch } = learningLater();
  const harness = await createOpenCodeHarness({ events: [] }, { options: { fetch, displayPolicy: (value) => value } });
  try {
    const port = harness.instance.environment;
    if (port.kind !== 'read') assert.fail('discovery is offered');
    const read = () => port.readEnvironment({ signal: AbortSignal.timeout(10_000), environmentId: parseAgentEnvironmentId('reuse'),
      workingDirectory: harness.workspace, configuration: openCodeSelectedConfiguration() });
    const before = JSON.stringify(await read());
    assert.ok(before.includes(LATER), 'not yet a credential: OpenCode\'s text as written');
    state.known = true;
    const after = await read();
    assertNoCredential('environment', after, LATER);
    assert.ok(JSON.stringify(after).includes('Uses [REDACTED] for its calls'));
  } finally {
    await harness.dispose();
  }
});

test('a login method label read before the credential was known is replaced when the methods are listed again', { timeout: 30_000 }, async () => {
  const { state, fetch } = learningLater();
  const recorded = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations;
  const corp = { id: 'corp', name: 'Corp', connections: [], methods: [{ type: 'oauth', id: 'browser', label: `Corp ${LATER}` }] };
  const harness = await createOpenCodeHarness({ events: [], integrations: { ...recorded, data: [...recorded.data, corp] } }, { options: { fetch } });
  try {
    const port = harness.instance.adapter.authentication;
    if (port.kind !== 'supported') assert.fail('logins are offered');
    assert.ok(JSON.stringify(await port.listMethods!()).includes(`Corp ${LATER}`), 'not yet a credential');
    state.known = true;
    const environment = harness.instance.environment;
    if (environment.kind !== 'read') assert.fail('discovery is offered');
    await environment.readEnvironment({ signal: AbortSignal.timeout(10_000), environmentId: parseAgentEnvironmentId('learn'),
      workingDirectory: harness.workspace, configuration: openCodeSelectedConfiguration() });
    const methods = await port.listMethods!();
    assertNoCredential('login methods', methods, LATER);
    assert.ok(methods.some((method) => method.label.includes('Corp [REDACTED]')), JSON.stringify(methods.map((method) => method.label)));
  } finally {
    await harness.dispose();
  }
});
