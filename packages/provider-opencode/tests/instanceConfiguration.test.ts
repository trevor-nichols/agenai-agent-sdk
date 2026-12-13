// ------------------------------------------------------------------------------------------------
//                instanceConfiguration.test.ts - The instance catalog before any session; strict, layered configuration
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { OPENCODE_PROVIDER_KEY } from '../src/index.js';
import { OpenCodeConfigurationError } from '../src/node/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_INSTANCE } from './support/harness.js';
import { openCodeTestDriver } from './support/openCodeDriver.js';

const outsideHarness = () => realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-instance-')));

test('listConfiguration before any session probes OpenCode in catalogWorkingDirectory and offers its catalog with OpenCode default current', { timeout: 30_000 }, async () => {
  const outside = outsideHarness();
  const [catalog, catalogLink] = [join(outside, 'catalog'), join(outside, 'catalog-link')];
  mkdirSync(catalog);
  symlinkSync(catalog, catalogLink);
  const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { driverConfiguration: { catalogWorkingDirectory: catalogLink } });
  try {
    assert.ok(harness.instance.configuration);
    const listed = await harness.instance.configuration.listConfiguration();
    assert.deepEqual(harness.requests().filter((entry) => entry.kind === 'launch').map((entry) => entry.cwd), [catalog]);
    assert.ok(!harness.requests().some((entry) => entry.method === 'POST' && entry.path === '/api/session'), 'the probe opened no OpenCode session');
    assert.deepEqual(listed.fields.map((field) => [field.key, field.currentValue, field.fieldKind === 'single_select' && field.options.map((option) => option.optionId)]), [
      ['agent', 'opencode-default', ['build', 'opencode-default', 'plan']],
      ['model', 'opencode-default', ['openai/gpt-6-luna', 'openai/gpt-6.1-sol', 'openai/gpt-6.1-terra', 'opencode-default', 'opencode/big-pickle',
        'opencode/flint-40b-free', 'opencode/nemotron-3.5-super-vl-free']],
      ['variant', 'opencode-default', ['high', 'low', 'max', 'medium', 'opencode-default', 'xhigh']],
    ]);
  } finally {
    await harness.dispose();
    rmSync(outside, { recursive: true, force: true });
  }
});

test('driver options are defaults that each instance\'s driverConfiguration overrides field by field', async () => {
  const outside = outsideHarness();
  const optionsHome = join(outside, 'home');
  mkdirSync(optionsHome);
  // The harness's driverConfiguration gives binaryPath (the scripted OpenCode), env, and credentials with OPENAI_API_KEY.
  const harness = await createOpenCodeHarness({ events: ['native-turn'], expectEnv: { HOME: optionsHome, ANTHROPIC_API_KEY: 'sk-ant-from-options' } }, {
    options: { binaryPath: join(outside, 'missing', 'opencode'), homePath: optionsHome, credentials: { providerEnv: { ANTHROPIC_API_KEY: 'sk-ant-from-options' } } },
  });
  try {
    await harness.createSession();
    const [launch] = harness.requests().filter((entry) => entry.kind === 'launch');
    assert.deepEqual(launch?.expectEnv, { HOME: true, ANTHROPIC_API_KEY: false }, 'homePath from the options; credentials replaced whole');
    assert.equal(launch?.credential, true, 'OPENAI_API_KEY from driverConfiguration');
    assert.ok(!launch?.env.includes('XDG_CONFIG_HOME'), 'the options\' homePath drops the inherited XDG directories');
  } finally {
    await harness.dispose();
    rmSync(outside, { recursive: true, force: true });
  }
});

test('unknown configuration keys are refused by name', async () => {
  for (const [driverConfiguration, message] of [
    [{ unexpected: true }, 'driverConfiguration has an unknown field "unexpected".'],
    [{ server: { kind: 'spawn', port: 4096 } }, 'server has an unknown field "port".'],
    [{ credentials: { providerEnv: { OPENAI_API_KEY: 'sk-openai-0001' }, apiKey: 'sk-openai-0001' } }, 'credentials has an unknown field "apiKey".'],
  ] as const) {
    let refused: unknown;
    try {
      const instance = await openCodeTestDriver().materialize({ providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE, driverConfiguration });
      await instance.dispose();
    } catch (error) {
      refused = error;
    }
    assert.ok(refused instanceof Error && refused.cause instanceof OpenCodeConfigurationError, message);
    assert.equal(refused.cause.message, message);
  }
});
