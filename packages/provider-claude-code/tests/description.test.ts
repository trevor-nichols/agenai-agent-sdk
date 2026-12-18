// ------------------------------------------------------------------------------------------------
//                description.test.ts - The root description against a default instance, its readiness and the live-smoke reader
// ------------------------------------------------------------------------------------------------
// The description is static. A default instance on the scripted harness is what it describes: its capabilities, provider key,
// login flows and recorded releases; and the live-smoke reader's fallback key list is the description's API-key list.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { CLAUDE_CODE_PROVIDER_DESCRIPTION, CLAUDE_CODE_PROVIDER_KEY, createClaudeCodeCapabilities } from '@agen-ai/provider-claude-code';
import {
  CLAUDE_AGENT_SDK_RECORDED_RELEASE, CLAUDE_CODE_RECORDED_RELEASE, createClaudeCodeProviderDriver, type ClaudeCodeProviderOptions,
} from '@agen-ai/provider-claude-code/node';
import { createScriptedClaudeSdk } from '@agen-ai/provider-claude-code/testing';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

import { temporaryDirectory, writeProbeClaude } from './support/harness.js';
import { TEST_CREDENTIALS } from './support/testRoute.js';

const NEWER = 'harness_version_newer_than_recorded';

/**
 * An instance on the scripted harness with the driver's default options unless `options` says otherwise. `env` replaces the inherited
 * environment, so no credential variable the developer exports reaches it.
 */
async function materialize(t: TestContext, input: {
  readonly claudeCode?: string;
  readonly agentSdk?: string;
  readonly options?: Partial<ClaudeCodeProviderOptions>;
} = {}) {
  const directory = await temporaryDirectory(t);
  const executable = await writeProbeClaude(directory);
  if (input.claudeCode) await writeFile(join(directory, 'version.txt'), `${input.claudeCode} (Claude Code)\n`);
  const sdk = createScriptedClaudeSdk([], input.agentSdk ? { version: input.agentSdk } : {});
  const driver = createClaudeCodeProviderDriver({
    sdk: async () => sdk, pathToClaudeCodeExecutable: executable,
    env: { PATH: '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude') }, ...input.options,
  });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-description'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(() => registry.dispose());
  return { driver, instance: registry.requireInstance(definition.instanceId) };
}

/** Every object and array `value` holds, itself included. */
function nested(value: unknown, found = new Set<object>()): Set<object> {
  if (typeof value === 'object' && value !== null && !found.has(value)) {
    found.add(value);
    for (const entry of Object.values(value)) nested(entry, found);
  }
  return found;
}

test('a default instance declares the description\'s capabilities, provider key and login flows', async (t) => {
  const { driver, instance } = await materialize(t);
  const { capabilities } = instance;
  assert.deepEqual([...nested(CLAUDE_CODE_PROVIDER_DESCRIPTION)].filter((entry) => !Object.isFrozen(entry)), []);
  assert.deepEqual(capabilities, CLAUDE_CODE_PROVIDER_DESCRIPTION.capabilities);
  assert.equal(capabilities.providerKey, CLAUDE_CODE_PROVIDER_DESCRIPTION.providerKey);
  assert.equal(driver.providerKey, CLAUDE_CODE_PROVIDER_DESCRIPTION.providerKey);
  assert.equal(CLAUDE_CODE_PROVIDER_KEY, CLAUDE_CODE_PROVIDER_DESCRIPTION.providerKey);
  assert.equal(capabilities.authentication.kind, 'supported');
  assert.deepEqual(capabilities.authentication.kind === 'supported' ? capabilities.authentication.flows : undefined,
    CLAUDE_CODE_PROVIDER_DESCRIPTION.authentication.harnessLogin.map(({ flow }) => flow));
});

test('the root capability factory declares what an instance declares, on each credential route', async (t) => {
  const login = (await materialize(t)).instance.capabilities;
  const key = (await materialize(t, { options: { credentials: TEST_CREDENTIALS } })).instance.capabilities;
  assert.deepEqual(createClaudeCodeCapabilities(), login);
  assert.deepEqual(createClaudeCodeCapabilities({ credentials: 'harness-login' }), login);
  assert.deepEqual(createClaudeCodeCapabilities({ credentials: 'api-key' }), key);
  assert.deepEqual(key.authentication, { kind: 'unsupported' }, 'the two routes differ where the API-key route has no login');
});

test('readiness advises one patch past each release the description records, and not at it', async (t) => {
  const claudeCode = CLAUDE_CODE_RECORDED_RELEASE;
  const agentSdk = CLAUDE_AGENT_SDK_RECORDED_RELEASE;
  assert.equal(CLAUDE_CODE_PROVIDER_DESCRIPTION.recordedRelease, '2.1.351 (Agent SDK 0.3.351)');
  assert.equal(CLAUDE_CODE_PROVIDER_DESCRIPTION.recordedRelease, `${claudeCode} (Agent SDK ${agentSdk})`);
  const nextPatch = (release: string) => release.replace(/\d+$/u, (patch) => String(Number(patch) + 1));
  const readiness = async (versions: { readonly claudeCode: string; readonly agentSdk: string }) => {
    const result = await (await materialize(t, versions)).instance.checkReadiness();
    const data = result.diagnostics.data as {
      executable: unknown; sdkVersion: string; compatibilityAdvisory?: { code: string }; sdkCompatibilityAdvisory?: { code: string };
    };
    assert.equal(result.status, 'ready');
    assert.equal(result.version, versions.claudeCode);
    assert.deepEqual(data.executable, { source: 'configured', claudeCodeVersion: versions.claudeCode });
    assert.equal(data.sdkVersion, versions.agentSdk);
    return [data.compatibilityAdvisory?.code, data.sdkCompatibilityAdvisory?.code];
  };
  assert.deepEqual(await readiness({ claudeCode, agentSdk }), [undefined, undefined]);
  assert.deepEqual(await readiness({ claudeCode: nextPatch(claudeCode), agentSdk }), [NEWER, undefined]);
  assert.deepEqual(await readiness({ claudeCode, agentSdk: nextPatch(agentSdk) }), [undefined, NEWER]);
});

test('the live-smoke reader\'s fallback for claude_code looks up exactly the description\'s API-key variables, in order', () => {
  // With no key set, the reader's search visits every candidate, so its lookups are its whole fallback list.
  const looked: string[] = [];
  const env = new Proxy({ AGEN_AI_LIVE_SMOKE: '1' }, {
    get(target, name, receiver) {
      if (typeof name === 'string' && !name.startsWith('AGEN_AI_')) looked.push(name);
      return Reflect.get(target, name, receiver);
    },
  });
  const settings = readLiveSmokeSettings(CLAUDE_CODE_PROVIDER_DESCRIPTION.providerKey, { env });
  assert.equal(settings.enabled && settings.credentials, 'harness-login');
  assert.deepEqual(looked, CLAUDE_CODE_PROVIDER_DESCRIPTION.authentication.apiKey);
  assert.deepEqual(CLAUDE_CODE_PROVIDER_DESCRIPTION.authentication.apiKey, ['ANTHROPIC_API_KEY']);
});
