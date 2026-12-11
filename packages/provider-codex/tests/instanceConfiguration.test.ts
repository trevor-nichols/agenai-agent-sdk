// ------------------------------------------------------------------------------------------------
//                instanceConfiguration.test.ts - Instance catalog and strict instance configuration (D35, MS007-D2) - Dependencies: seams instance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';

import { parseAgentInstanceId, parseAgentProviderKey, type AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { AgentProviderRegistryError, createAgentProviderRegistry } from '@agen-ai/agent-runtime';

import { createCodexProviderDriver } from '../src/node/index.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { createSeamsInstance, recordedCodex, sentRequests } from './support/seamsInstance.js';

const CATALOG_KEYS = ['approval_policy', 'approvals_reviewer', 'model', 'permission_profile', 'reasoning_effort', 'sandbox_mode'];
const API_KEY = 'sk-proj-seams-instance-configuration-4f9c2a';

function currentValues(catalog: AgentConfigurationCatalog) {
  return catalog.fields.map((field) => [field.key, field.fieldKind === 'single_select' ? field.currentValue : null]);
}

function optionIds(catalog: AgentConfigurationCatalog, key: string) {
  const field = catalog.fields.find((candidate) => candidate.key === key);
  return field?.fieldKind === 'single_select' ? field.options.map((option) => option.optionId) : [];
}

/** Every error in the chain, outermost first. */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let current = error; current !== undefined; current = current instanceof Error ? current.cause : undefined) {
    chain.push(current);
  }
  return chain;
}

test('the instance catalog before any session is the recorded catalog, read by a settings probe that never reads the account', async (t) => {
  const fixture = await createSeamsInstance();
  t.after(() => fixture.dispose());

  const catalog = await fixture.instance.configuration!.listConfiguration();

  assert.deepEqual(currentValues(catalog), CATALOG_KEYS.map((key) => [key, 'codex-default']));
  assert.deepEqual(optionIds(catalog, 'model'),
    ['codex-default', ...CODEX_EFFECTIVE_CONFIGURATION.modelList.data.map(({ model }) => model).sort()]);
  assert.deepEqual(fixture.spawns.map(({ purpose }) => purpose), ['probe']);
  assert.deepEqual(sentRequests(fixture.spawns[0]!.codex).map(([method, params]) => method === 'initialize' ? [method] : [method, params]), [
    ['initialize'],
    ['config/read', { includeLayers: false, cwd: fixture.workingDirectory }],
    ['configRequirements/read', {}],
    ['model/list', { limit: 100, includeHidden: false }],
    ['permissionProfile/list', { cwd: fixture.workingDirectory, limit: 100 }],
  ]);
});

test('a failed later catalog read keeps the last published catalog', async (t) => {
  let clock = Date.parse('2026-11-19T15:00:00.000Z');
  const fixture = await createSeamsInstance({
    options: { now: () => new Date(clock) },
    codex: (purpose, index) => purpose === 'probe' && index === 1
      ? recordedCodex({ 'model/list': { error: { code: -32603, message: 'model listing failed' } } })
      : undefined,
  });
  t.after(() => fixture.dispose());
  const configuration = fixture.instance.configuration!;

  const published = await configuration.listConfiguration();
  clock += 30_001;
  assert.deepEqual(await configuration.listConfiguration(), published);
  assert.deepEqual(fixture.spawns.map(({ purpose, codex }) => [purpose, sentRequests(codex).map(([method]) => method)]), [
    ['probe', ['initialize', 'config/read', 'configRequirements/read', 'model/list', 'permissionProfile/list']],
    ['probe', ['initialize', 'config/read', 'configRequirements/read', 'model/list']],
  ]);
});

test("instance configuration wins field by field over the driver's defaults and replaces the driver's env", async (t) => {
  const fixture = await createSeamsInstance({
    options: { binaryPath: '/opt/driver/bin/codex', homePath: '/srv/driver/codex-home', env: { A: '1' } },
    configuration: { binaryPath: '/opt/instance/bin/codex', env: { B: '2' } },
  });
  t.after(() => fixture.dispose());

  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  await session.close({ reason: 'other' });

  const env = { B: '2', CODEX_HOME: '/srv/driver/codex-home' };
  assert.deepEqual(fixture.spawns.map(({ purpose, command, env: childEnv }) => [purpose, command, childEnv]), [
    ['probe', '/opt/instance/bin/codex', env],
    ['session', '/opt/instance/bin/codex', env],
  ]);
});

test('invalid instance configuration is refused at registry creation without repeating the API key', async (t) => {
  const cases: readonly [string, Readonly<Record<string, unknown>>, readonly [string, readonly PropertyKey[]]][] = [
    ['an unknown key', { workspaceRoot: '/workspace' }, ['unrecognized_keys', []]],
    ['a relative binaryPath', { binaryPath: 'bin/codex' }, ['custom', ['binaryPath']]],
    ['a relative homePath', { homePath: '.codex' }, ['custom', ['homePath']]],
    ['a non-string env value', { env: { PATH: '/usr/bin', RETRIES: 3 } }, ['invalid_type', ['env', 'RETRIES']]],
  ];
  for (const [name, invalid, [code, path]] of cases) {
    await t.test(name, async () => {
      const refusal = await createAgentProviderRegistry({
        drivers: [createCodexProviderDriver()],
        definitions: [{
          providerKey: parseAgentProviderKey('codex'),
          instanceId: parseAgentInstanceId('codex-invalid'),
          driverConfiguration: { credentials: { apiKey: API_KEY }, ...invalid },
        }],
      }).then(() => assert.fail('The registry accepted the configuration.'), (error: unknown) => error);

      assert.ok(refusal instanceof AgentProviderRegistryError);
      assert.equal(refusal.code, 'invalid_instance_configuration');
      const issues = (causeChain(refusal).at(-1) as { issues?: { code: string; path: PropertyKey[] }[] }).issues;
      assert.deepEqual(issues?.map((issue) => [issue.code, issue.path]), [[code, path]]);
      for (const error of causeChain(refusal)) {
        assert.equal(error instanceof Error && error.message.includes(API_KEY), false);
      }
      assert.equal(inspect(refusal, { depth: null }).includes(API_KEY), false);
    });
  }
});
