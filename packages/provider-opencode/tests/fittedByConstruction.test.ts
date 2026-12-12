// ------------------------------------------------------------------------------------------------
//                fittedByConstruction.test.ts - Raw text is fitted once, fitted text is never judged again, no span is matched into (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { AgentAuthenticationProgress, AgentProviderAuthenticationStartInput } from '@agen-ai/agent-runtime';

import { openCodeRecordingPath, type OpenCodeScriptedScenario } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, type OpenCodeHarness } from './support/harness.js';

const PARTIAL = 'test-value-0000-ab';
const VALUE = 'test-value-0000-abcdefgh';
/** Five of a six-character credential, then a space OpenCode wrote and the canonical form drops. */
const TWIN = 'L7tv0';

function integrations(extra: readonly unknown[] = []) {
  const recorded = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations;
  return { ...recorded, data: [...recorded.data, ...extra] };
}

async function opened(scenario: Partial<OpenCodeScriptedScenario>, extraSecretValues: readonly string[]) {
  return createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), ...scenario },
    { options: { extraSecretValues, limits: { loginPollIntervalMs: 20 } }, driverConfiguration: { credentials: 'harness-login' } });
}

function port(harness: OpenCodeHarness) {
  const authentication = harness.instance.adapter.authentication;
  if (authentication.kind !== 'supported') throw new Error('login unsupported');
  return authentication;
}

async function progressOf(harness: OpenCodeHarness, input: AgentProviderAuthenticationStartInput): Promise<readonly AgentAuthenticationProgress[]> {
  const progress: AgentAuthenticationProgress[] = [];
  for await (const output of port(harness).start(input)) if (output.kind === 'authentication') progress.push(output.progress);
  return progress;
}

for (const [flow, methodId, url] of [
  ['browser', 'openai:chatgpt-browser', `https://auth.example.com/oauth/authorize?state=${PARTIAL}`],
  ['device_code', 'opencode:device', `https://auth.example.com/device?user_code=${PARTIAL}`],
] as const) {
  test(`OpenCode's raw ${flow} verification URL${flow === 'device_code' ? ', user code' : ''} and interaction are fitted: a partial credential at a value's end never leaks`,
    { timeout: 30_000 }, async () => {
      const harness = await opened({ oauth: { [methodId]: { polls: 1, outcome: 'complete', url } } }, [VALUE]);
      try {
        const progress = await progressOf(harness, { attemptId: `login:${flow}`, flow, methodId });
        const awaiting = progress.find((entry) => entry.status === 'awaiting_user');
        assert.ok(awaiting?.verificationUrl?.endsWith('[REDACTED]'), awaiting?.verificationUrl);
        assert.ok(!JSON.stringify(progress).includes(PARTIAL), JSON.stringify(awaiting));
        if (flow === 'device_code') assert.equal(awaiting?.userCode, '[REDACTED]');
        assert.equal(progress.at(-1)?.status, 'completed');
      } finally {
        await harness.dispose();
      }
    });
}

test('a login method\'s and a connection\'s fitted labels are never judged again: the twin OpenCode wrote stays, in listMethods and readiness', { timeout: 30_000 }, async () => {
  const corp = { id: 'corp', name: 'Corp', methods: [{ id: 'browser', type: 'oauth', label: `Browser ${TWIN} ` }],
    connections: [{ type: 'credential', method: 'oauth', id: 'cred_corp_1', label: `Browser ${TWIN} ` }] };
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations([corp]) },
    { options: { extraSecretValues: [`${TWIN}x`] }, driverConfiguration: { credentials: 'harness-login' } });
  try {
    const methods = await port(harness).listMethods!();
    assert.deepEqual(methods.filter(({ methodId }) => methodId.startsWith('corp:')).map(({ label }) => label), [`Corp: Browser ${TWIN}`]);
    const readiness = await harness.checkReadiness();
    const connections = (readiness.diagnostics?.data as { authentication?: { connections?: readonly { integrationId: string; label?: string }[] } })
      ?.authentication?.connections ?? [];
    assert.deepEqual(connections.filter(({ integrationId }) => integrationId === 'corp').map(({ label }) => label), [`Browser ${TWIN}`]);
  } finally {
    await harness.dispose();
  }
});

test('a credential that would reach into a placeholder the display put there is never matched into it', { timeout: 30_000 }, async () => {
  const id = 'per_span_reach';
  const ask = { event: { type: 'permission.asked', data: { id, sessionID: OPENCODE_TEST_SESSION, action: 'list',
    resources: ['F3G7r38mwdt[REDACTED]odco done'], save: [] } } };
  const replied = { gate: `permission:${id}`, event: { type: 'permission.replied', data: { requestID: id, sessionID: OPENCODE_TEST_SESSION, reply: 'once' } } };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([ask, replied])] },
    { options: { extraSecretValues: ['F3G7r38m[', 'wdt[REDACTED]odc'] } });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('List'),
      (request) => (request.requestKind === 'approval' ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'once' as never } : 'skip'));
    const opened = events.find((event) => event.type === 'request.opened');
    const prompt = opened?.type === 'request.opened' ? opened.payload.request.prompt : '';
    assert.ok(prompt.includes('F3G7r38m[REDACTED]o done'), prompt);
    assert.equal(prompt.split('REDACTED').length, prompt.split('[REDACTED]').length, prompt);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});
