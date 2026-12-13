// ------------------------------------------------------------------------------------------------
//                displayPlantedSurfaces.test.ts - Each field of Codex's recorded answers replayed with a credential and with an ordinary value - Dependencies: credentialDifferentialSurfaces
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, CODEX_RECORDED_USER_AGENT } from '../src/testing/index.js';
import { CODEX_ACCOUNT_QUOTA_FIXTURE } from './support/accountQuotaNativeServer.js';
import { answering, readAccount, readSettings, surfaceBaseline, surfaceDifferences, type Surface } from './support/credentialDifferentialSurfaces.js';
import { instanceCredentials, matrixCredentialRoutes, PLANTED_CREDENTIALS, stringFields, withPlantedConfiguration } from './support/displayPlanting.js';

const RECORDED: readonly Surface[] = [
  ...Object.entries(CODEX_EFFECTIVE_CONFIGURATION.cases).map(([name, recorded]) => ({
    name: `config/read ${name}`, native: withPlantedConfiguration(recorded.configRead), baselineNative: recorded.configRead as unknown as CodexJsonValue, input: answering('config/read'), read: readSettings,
  })),
  { name: 'model/list', native: CODEX_EFFECTIVE_CONFIGURATION.modelList as unknown as CodexJsonValue, input: answering('model/list'), read: readSettings },
  { name: 'initialize', native: { userAgent: CODEX_RECORDED_USER_AGENT }, input: answering('initialize'), read: readAccount },
  {
    name: 'account/read', input: answering('account/read', { harnessLogin: true }), read: readAccount,
    native: { account: { type: 'chatgpt', email: 'member@example.com', planType: 'plus' }, requiresOpenaiAuth: true },
  },
  ...Object.entries(CODEX_ACCOUNT_QUOTA_FIXTURE.examples).map(([name, result]) => ({
    name: `account/rateLimits/read ${name}`, native: result as CodexJsonValue, input: answering('account/rateLimits/read', { harnessLogin: true }), read: readAccount,
  })),
];

const EXPECTED_SURFACE_CASES: Readonly<Record<string, number>> = {
  'config/read unset': 3864,
  'config/read neverReadOnly': 4968,
  'config/read granularModel': 4968,
  'model/list': 20010,
  initialize: 138,
  'account/read': 396,
  'account/rateLimits/read full': 1584,
  'account/rateLimits/read sparse': 132,
  'account/rateLimits/read unknownPool': 0,
  'account/rateLimits/read noMultiPool': 396,
};

test('recorded catalog, readiness, account and quota answers redact each credential placement through each wire framing', async () => {
    const found = [];
    for (const surface of RECORDED) {
      const cases = await surfaceDifferences(surface);
      const loginOnly = surface.input(surface.native).harnessLogin === true;
      const fullRoutes = loginOnly ? instanceCredentials(true).length : Object.keys(PLANTED_CREDENTIALS).length;
      const expected = EXPECTED_SURFACE_CASES[surface.name]! / fullRoutes * matrixCredentialRoutes(loginOnly).length;
      assert.equal(cases.length, expected, surface.name);
      found.push(...cases);
    }
    const problems = found.flatMap(({ name, problems }) => problems.map((problem) => `${name}: ${problem}`));
    assert.equal(problems.length, 0, problems.slice(0, 20).join('\n'));
    assert.deepEqual([...new Set(found.filter(({ refused }) => refused.length > 0).map(({ name }) => name))], []);
    assert.deepEqual(found.filter(({ served }) => !served).map(({ name }) => name), []);
});

test('every recorded surface has an independently counted planting matrix', () => {
  const computed = Object.fromEntries(RECORDED.map((surface) => {
    const routes = surface.input(surface.native).harnessLogin ? instanceCredentials(true).length : Object.keys(PLANTED_CREDENTIALS).length;
    return [surface.name, stringFields(surface.native).length * routes * 6];
  }));
  assert.deepEqual(computed, EXPECTED_SURFACE_CASES);
});

test('every recorded surface matches its native no-credential baseline', async () => {
  const comparisons = await Promise.all(RECORDED.map(async (surface) => [surface.name, await surfaceBaseline(surface)] as const));
  assert.equal(comparisons.length, RECORDED.length);
  assert.deepEqual(comparisons.filter(([, { problems, refused }]) => problems.length || refused.length), []);
});
