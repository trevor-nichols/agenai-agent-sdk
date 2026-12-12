// ------------------------------------------------------------------------------------------------
//                credentials.test.ts - Provider variables reach `opencode serve` exactly, and only it
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { OPENCODE_PROVIDER_KEY } from '../src/index.js';
import { OpenCodeConfigurationError } from '../src/node/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_INSTANCE, type OpenCodeHarness } from './support/harness.js';
import { openCodeTestDriver } from './support/openCodeDriver.js';

/** Variables the scripted launcher, the operating system and Node itself (`UV_USE_IO_URING` on Linux) add to a child. */
const WRAPPER_VARIABLES = /^(?:OPENCODE_PEER_SCENARIO|PWD|OLDPWD|SHLVL|_|__CF_[A-Z_]+|UV_USE_IO_URING)$/u;
const PROVIDER_ENV = { OPENAI_API_KEY: 'sk-openai-0001', ANTHROPIC_API_KEY: 'sk-ant-0002', OPENROUTER_API_KEY: 'sk-or-0003' };
const SECRET = 'sk-refused-secret-0005';

/** The variable names each `opencode serve` launch or `opencode --version` run received, oldest first. */
const received = (harness: OpenCodeHarness, kind: 'launch' | 'version') => harness.requests().filter((entry) => entry.kind === kind)
  .map((entry) => (entry.env as string[]).filter((name) => !WRAPPER_VARIABLES.test(name)));

/** The driver's refusal and every error wrapped around it. */
async function refusal(driverConfiguration: Readonly<Record<string, unknown>>): Promise<readonly Error[]> {
  let instance;
  try {
    instance = await openCodeTestDriver().materialize({ providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE, driverConfiguration });
  } catch (error) {
    const chain: Error[] = [];
    for (let link: unknown = error; link instanceof Error; link = link.cause) chain.push(link);
    return chain;
  }
  await instance.dispose();
  return assert.fail('the configuration was accepted');
}

test('providerEnv hands OpenCode exactly the provider variables it was given, beside the instance environment', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], expectEnv: PROVIDER_ENV },
    { driverConfiguration: { credentials: { providerEnv: PROVIDER_ENV } } });
  try {
    await harness.createSession();
    const [launch] = harness.requests().filter((entry) => entry.kind === 'launch');
    assert.deepEqual(launch?.expectEnv, { OPENAI_API_KEY: true, ANTHROPIC_API_KEY: true, OPENROUTER_API_KEY: true });
    assert.deepEqual(received(harness, 'launch'), [[
      'ANTHROPIC_API_KEY', 'APPLICATION_ONLY_VALUE', 'HOME', 'OPENAI_API_KEY', 'OPENCODE_PASSWORD', 'OPENROUTER_API_KEY', 'PATH', 'XDG_CONFIG_HOME',
    ]]);
  } finally {
    await harness.dispose();
  }
});

test('a documented provider variable with a leading digit (302AI_API_KEY) reaches OpenCode', async () => {
  const providerEnv = { '302AI_API_KEY': 'sk-302ai-0004' };
  const harness = await createOpenCodeHarness({ events: ['native-turn'], expectEnv: providerEnv }, { driverConfiguration: { credentials: { providerEnv } } });
  try {
    await harness.createSession();
    const [launch] = harness.requests().filter((entry) => entry.kind === 'launch');
    assert.deepEqual(launch?.expectEnv, { '302AI_API_KEY': true });
  } finally {
    await harness.dispose();
  }
});

test('refused credentials fail the instance with an error that names the variable and never contains its value', async () => {
  const refusedNames = ['OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_SERVER_USERNAME', 'HOME', 'PATH'];
  for (const [label, providerEnv, message] of [
    ['a name with a hyphen', { 'OPENAI-API-KEY': SECRET }, 'credentials.providerEnv variable "OPENAI-API-KEY" is not a valid name.'],
    ['a name with a space', { 'OPENAI API KEY': SECRET }, 'credentials.providerEnv variable "OPENAI API KEY" is not a valid name.'],
    ['a name past 128 characters', { ['K'.repeat(129)]: SECRET }, `credentials.providerEnv variable "${'K'.repeat(64)}" is not a valid name.`],
    ...refusedNames.map((name) => [`the refused name ${name}`, { [name]: SECRET },
      `credentials.providerEnv may not set ${name}; it is the provider's own or belongs in env.`] as const),
    ['a value past 8,192 bytes', { OPENAI_API_KEY: `${SECRET}${'x'.repeat(8_192)}` }, 'credentials.providerEnv OPENAI_API_KEY exceeds 8,192 bytes.'],
    ['a multi-line value', { OPENAI_API_KEY: `${SECRET}\n${SECRET}` }, 'credentials.providerEnv OPENAI_API_KEY contains a NUL or line break.'],
    ['a carriage return', { OPENAI_API_KEY: `${SECRET}\r` }, 'credentials.providerEnv OPENAI_API_KEY contains a NUL or line break.'],
    ['a NUL', { OPENAI_API_KEY: `${SECRET}\0` }, 'credentials.providerEnv OPENAI_API_KEY contains a NUL or line break.'],
    ['an empty value', { OPENAI_API_KEY: '' }, 'credentials.providerEnv OPENAI_API_KEY must be a non-empty string.'],
    ['33 variables', Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`PROVIDER_${index}_API_KEY`, SECRET])),
      'credentials.providerEnv must have 1 to 32 entries.'],
  ] as const) {
    const chain = await refusal({ credentials: { providerEnv } });
    assert.equal(chain.find((error) => error instanceof OpenCodeConfigurationError)?.message, message, label);
    for (const error of chain) assert.ok(!JSON.stringify(error, Object.getOwnPropertyNames(error)).includes(SECRET), `${label}: ${error.name}`);
  }
});

test('harness-login adds nothing: OpenCode receives the instance environment and its server password only', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { driverConfiguration: { credentials: 'harness-login' } });
  try {
    await harness.createSession();
    assert.deepEqual(received(harness, 'launch'), [['APPLICATION_ONLY_VALUE', 'HOME', 'OPENCODE_PASSWORD', 'PATH', 'XDG_CONFIG_HOME']]);
  } finally {
    await harness.dispose();
  }
});

test('`opencode --version` never receives the provider variables or the server password', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { driverConfiguration: { credentials: { providerEnv: PROVIDER_ENV } } });
  try {
    await harness.createSession();
    assert.deepEqual(received(harness, 'version'), [['APPLICATION_ONLY_VALUE', 'HOME', 'PATH', 'XDG_CONFIG_HOME']]);
  } finally {
    await harness.dispose();
  }
});
