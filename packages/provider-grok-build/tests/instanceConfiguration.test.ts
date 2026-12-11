// ------------------------------------------------------------------------------------------------
//                instanceConfiguration.test.ts - Configuration, discovery and image capabilities
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';
import { createScriptedGrokBuildProcess, writeScriptedGrokBuildExecutable, type GrokBuildJson } from '@agen-ai/provider-grok-build/testing';

import { createGrokBuildAdapterHarness } from './support/grokBuildAdapterTestHarness.js';

test('Grok 1.0.99 publishes harness defaults, permission modes and image inputs before opening a session', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { version: '1.0.99' });
  t.after(harness.cleanup);
  const instance = await harness.instance;
  const readiness = await instance.checkReadiness();
  assert.equal(readiness.status, 'ready');
  assert.equal(readiness.version, '1.0.99');
  assert.match(JSON.stringify(readiness.diagnostics.data), /grok_build_version_newer_than_recorded/u);
  const port = instance.configuration;
  assert.ok(port?.readInputCapability);
  const catalog = await port.listConfiguration();
  assert.deepEqual(catalog.fields.map((field) => [field.key, field.fieldKind === 'single_select' ? field.currentValue : null]), [
    ['model', 'grok-default'], ['permission_mode', 'grok-default'], ['reasoning_effort', 'grok-default'],
  ]);
  const permission = catalog.fields.find(({ key }) => key === 'permission_mode');
  assert.ok(permission?.fieldKind === 'single_select');
  assert.deepEqual(permission.options.map(({ optionId }) => optionId), ['auto', 'bypassPermissions', 'default', 'grok-default']);
  const observed = await port.readInputCapability({ declared: instance.capabilities.input });
  assert.equal(observed.images.kind, 'supported');
  assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/new' || method === 'session/load'), []);
});

test('image discovery follows the most recent native initialize', async (t) => {
  let advertised = false;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    script: { initialize: (recorded) => ({ ...recorded,
      agentCapabilities: { ...recorded.agentCapabilities as Record<string, GrokBuildJson>, promptCapabilities: { image: advertised } },
    }) },
  });
  t.after(harness.cleanup);
  const instance = await harness.instance;
  const read = instance.configuration?.readInputCapability;
  assert.ok(read);
  const input = { declared: instance.capabilities.input };
  assert.deepEqual((await read(input)).images, { kind: 'unsupported' });
  await instance.configuration?.listConfiguration();
  assert.deepEqual((await read(input)).images, { kind: 'unsupported' });

  advertised = true;
  await harness.createSession();
  const imageInput = (await read(input)).images;
  assert.equal(imageInput.kind, 'supported');
  if (imageInput.kind === 'supported') assert.deepEqual(imageInput.mediaTypes, ['image/png', 'image/jpeg']);
});

test('strict JSON instance settings override driver credentials and reject unknown or contradictory routing', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { credentials: { apiKey: 'provider-credential-default' } },
    driverConfiguration: { credentials: { authProviderCommand: 'instance-credential-override' } },
  });
  t.after(harness.cleanup);
  await harness.createSession();
  assert.deepEqual(harness.peer.received.find(({ method }) => method === 'authenticate')?.params, { methodId: 'grok.com' });
  assert.equal(harness.peer.launches[0]?.env.GROK_AUTH_PROVIDER_COMMAND, 'instance-credential-override');

  const driver = createGrokBuildProviderDriver();
  const definition = { instanceId: parseAgentInstanceId('invalid-grok-configuration'), providerKey: driver.providerKey };
  for (const driverConfiguration of [
    { unknown: true }, { credentials: { apiKey: 'fixture-key', authProviderCommand: 'fixture-command' } },
  ]) {
    await assert.rejects(createAgentProviderRegistry({ drivers: [driver], definitions: [{ ...definition, driverConfiguration }] }),
      { code: 'invalid_instance_configuration' });
  }
});

test('instance disposal retries the exact sessionless peer when configuration cleanup fails', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'grok-config-cleanup-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const binaryPath = await writeScriptedGrokBuildExecutable({ directory: cwd });
  const peer = createScriptedGrokBuildProcess();
  let stopAttempts = 0;
  const driver = createGrokBuildProviderDriver({
    binaryPath,
    catalogWorkingDirectory: cwd,
    processFactory(input) {
      const process = peer.processFactory(input);
      return { ...process, async terminate() {
        stopAttempts += 1;
        if (stopAttempts === 1) throw new Error('The original Grok process is still alive.');
        await process.terminate();
      } };
    },
  });
  const instanceId = parseAgentInstanceId('grok-cleanup');
  const registry = await createAgentProviderRegistry({
    drivers: [driver], definitions: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }],
  });
  t.after(() => registry.dispose());
  const configuration = registry.requireInstance(instanceId).configuration;
  assert.ok(configuration);
  await assert.rejects(async () => configuration.listConfiguration(), { name: 'ProviderStartupCleanupError' });
  assert.equal(stopAttempts, 1);
  assert.deepEqual(peer.terminations, []);
  await registry.dispose();
  assert.equal(stopAttempts, 2);
  assert.deepEqual(peer.terminations, [1]);
  assert.equal(peer.launches.length, 1);
});
