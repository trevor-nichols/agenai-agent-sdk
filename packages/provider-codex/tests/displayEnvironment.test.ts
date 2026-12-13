// ------------------------------------------------------------------------------------------------
//                displayEnvironment.test.ts - Codex skill text in instance and session environment reads passes the display policy once - Dependencies: environmentFixture
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId, type AgentEnvironmentSnapshot } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { createEnvironmentSession, createInstanceEnvironment } from './support/environmentFixture.js';

const SEEN = '·';
/** Marks each Codex text it is shown; a second pass shows as two marks, a bypass as none. */
const markingPolicy: ProviderDisplayPolicy = (value, { kind }) => (kind === 'identity' ? value : `${value}${SEEN}`);
const identityPolicy: ProviderDisplayPolicy = (value) => value;
const ENVIRONMENT = parseAgentEnvironmentId('codex-environment-a');

function shownSkills(snapshot: AgentEnvironmentSnapshot) {
  if (snapshot.content.kind !== 'available') throw new Error('Codex content is unavailable.');
  return snapshot.content.catalog.content.map(({ name, summary }) => ({ name, summary }));
}

async function instanceRead(t: test.TestContext, policy: ProviderDisplayPolicy | undefined) {
  const environment = await createInstanceEnvironment(t, policy === undefined ? {} : { displayPolicy: policy });
  return shownSkills(await environment.read(ENVIRONMENT));
}

async function sessionRead(t: test.TestContext, policy: ProviderDisplayPolicy | undefined) {
  const environment = await createEnvironmentSession(t, policy === undefined ? {} : { options: { displayPolicy: policy } });
  return shownSkills(await environment.read());
}

for (const [surface, read] of [['an instance', instanceRead], ['a session', sessionRead]] as const) {
  test(`skill names and descriptions in ${surface} environment read pass the display policy once`, async (t) => {
    assert.deepEqual(await read(t, markingPolicy), [{ name: `review${SEEN}`, summary: `Review.${SEEN}` }]);
  });

  test(`without a policy, or with one that changes nothing, ${surface} environment read shows Codex's skill text`, async (t) => {
    assert.deepEqual(await read(t, undefined), [{ name: 'review', summary: 'Review.' }]);
    assert.deepEqual(await read(t, identityPolicy), [{ name: 'review', summary: 'Review.' }]);
  });
}
