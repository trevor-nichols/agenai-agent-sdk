// ------------------------------------------------------------------------------------------------
//                grokBuildSurface.live.test.ts - Installed Grok steering and native account quota
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';

import { apiKey as key, binaryPath, skipLiveRoute } from './settings.js';

const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: homedir(), TMPDIR: tmpdir() };

test('installed Grok queues steering during an active host turn', {
  skip: skipLiveRoute('api-key'),
  timeout: 90_000,
}, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ms008-grok-steering-')));
  const cwd = join(root, 'workspace');
  const homePath = join(root, 'home');
  await Promise.all([mkdir(cwd), mkdir(homePath)]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const driver = createGrokBuildProviderDriver({
    binaryPath, credentials: { apiKey: key! }, homePath, env, catalogWorkingDirectory: cwd,
  });
  const instanceId = parseAgentInstanceId('grok-live-steering');
  const host = await createAgentHost({ drivers: [driver], instances: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }] });
  try {
    const session = await host.openSession({ instanceId, cwd });
    assert.ok(session.steer);
    const steer = session.steer;
    let receipt: ReturnType<typeof steer> | undefined;
    const result = await session.run(
      'Use the terminal to run exactly sleep 5. Then report that you finished. Do not write files.',
      {
        onEvent(event) {
          if (!receipt && event.type === 'item.started' && event.payload.itemKind === 'command_execution') {
            receipt = steer('After the command finishes include MS008_STEERING_RECEIVED in your response.');
            void receipt.catch(() => undefined);
          }
        },
        async onRequest(request) {
          if (request.requestKind !== 'approval') return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' };
          const choice = request.options.find(({ optionId }) => optionId === 'allow-once')
            ?? request.options.find(({ decision }) => decision === 'approved');
          assert.ok(choice, 'Grok did not offer a native approval for its read-only sleep command.');
          return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: choice.optionId };
        },
      },
    );
    assert.ok(receipt, 'The live turn did not expose an active command.');
    assert.equal((await receipt).status, 'delivered');
    assert.equal(result.outcome, 'completed');
    await session.close();
    t.diagnostic('Grok acknowledged an interjection while the command was active and the host run completed.');
  } catch (error) {
    const safe = error instanceof assert.AssertionError && !error.message.includes(key ?? '\0') ? error.message : undefined;
    throw new Error(safe ?? 'Native steering smoke failed.');
  } finally {
    await host.dispose();
  }
});

test('installed Grok reads quota using its existing native account when available', {
  skip: skipLiveRoute('harness-login'),
  timeout: 30_000,
}, async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'ms008-grok-quota-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const driver = createGrokBuildProviderDriver({
    binaryPath, credentials: 'harness-login', env, catalogWorkingDirectory: cwd,
  });
  const instanceId = parseAgentInstanceId('grok-live-account-quota');
  const registry = await createAgentProviderRegistry({ drivers: [driver],
    definitions: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }] });
  try {
    const instance = registry.requireInstance(instanceId);
    const state = await instance.authenticationState?.read();
    if (state?.status !== 'authenticated' || state.method !== 'harness_login') return t.skip('Grok has no usable existing account login.');
    assert.equal(instance.accountQuota.kind, 'query_and_observe');
    const result = await instance.accountQuota.query({ signal: AbortSignal.timeout(15_000) });
    if (result.state === 'authentication_required') return t.skip('The existing account did not authorize Grok billing.');
    assert.equal(result.state, 'available');
    t.diagnostic('Native Grok account quota was available without an application token.');
  } finally {
    await registry.dispose();
  }
});
