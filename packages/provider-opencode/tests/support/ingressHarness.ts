// ------------------------------------------------------------------------------------------------
//                ingressHarness.ts - Drive ingress limits through the OpenCode driver and runtime
// ------------------------------------------------------------------------------------------------

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../../src/index.js';
import type { OpenCodeIngressLimits } from '../../src/node/ingressQueue.js';
import type { OpenCodeProviderOptions } from '../../src/node/index.js';
import { startScriptedOpenCodeServer, type OpenCodeScriptedScenario } from '../../src/testing/index.js';
import { OPENCODE_TEST_INSTANCE, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration } from './harness.js';
import { openCodeTestDriver } from './openCodeDriver.js';

export async function createIngressHarness(scenario: OpenCodeScriptedScenario, input: {
  readonly limits: OpenCodeIngressLimits;
  readonly options?: OpenCodeProviderOptions;
  readonly native?: boolean;
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-ingress-')));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { mode: 0o700 });
  const server = await startScriptedOpenCodeServer({ directory: join(root, 'peer'), cwd: workspace, scenario });
  const driver = openCodeTestDriver(input.options, input.limits);
  const definition = { providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE,
    driverConfiguration: { server: { kind: 'attach', url: server.url } } };
  const registry = input.native ? undefined : await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  const instance = registry?.requireInstance(OPENCODE_TEST_INSTANCE) ?? await driver.materialize(definition);
  return {
    server,
    createSession: () => instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: workspace,
      configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined }),
    async dispose() {
      try {
        if (registry) await registry.dispose();
        else await instance.dispose();
      } finally {
        await server.stop();
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}
