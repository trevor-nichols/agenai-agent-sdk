// ------------------------------------------------------------------------------------------------
//                environmentInstanceCleanup.test.ts - Instance discovery client cleanup and receipt fencing - Dependencies: environment/instance, environmentFixture
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentEnvironmentId, parseAgentInstanceId, type AgentEnvironmentId } from '@agen-ai/agent-protocol';
import { createProviderEnvironmentSource, createProviderEnvironmentSources } from '@agen-ai/provider-kit/node';

import { createCodexInstanceEnvironment } from '../src/node/environment/instance.js';
import { createCodexEnvironmentFixture } from './support/environmentFixture.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const ENVIRONMENT_A = parseAgentEnvironmentId('codex-instance-environment-a');
const ENVIRONMENT_B = parseAgentEnvironmentId('codex-instance-environment-b');

/**
 * The driver's instance environment with clients whose close or initialize can fail. The public port's
 * receipt runs before the provider read, so the provider's own skills/list receipt is only reachable here.
 */
function createHarness(t: TestContext) {
  let next: Parameters<typeof createCodexEnvironmentFixture>[1] = {};
  const sources = createProviderEnvironmentSources();
  const source = createProviderEnvironmentSource({
    environmentSources: sources, instanceId: parseAgentInstanceId('codex-instance-environment-test'),
    readAuthority: () => 'codex-environment-authority-a',
  });
  const opened: ReturnType<typeof createCodexEnvironmentFixture>[] = [];
  const environment = createCodexInstanceEnvironment({
    source,
    openClient: async (read) => {
      const fixture = createCodexEnvironmentFixture(undefined, next);
      next = {};
      opened.push(fixture);
      return { client: fixture.client, workingDirectory: read.workingDirectory, close: fixture.close };
    },
    now: () => new Date('2026-09-08T12:00:00.000Z'),
  });
  t.after(async () => {
    await environment.dispose().catch(() => undefined);
    source.dispose();
    sources.dispose();
  });
  return {
    environment, source, opened,
    setNextClient(options: Parameters<typeof createCodexEnvironmentFixture>[1]) { next = options; },
    read(environmentId: AgentEnvironmentId, onProviderExecutionStarted?: () => void) {
      return environment.port.kind === 'unsupported' ? assert.fail('unsupported') : environment.port.readEnvironment({
        signal: new AbortController().signal, environmentId, workingDirectory: '/workspace/a',
        configuration: codexTestConfiguration(),
        ...(onProviderExecutionStarted === undefined ? {} : { onProviderExecutionStarted }),
      });
    },
  };
}

test('a transient Codex client cleanup failure is retried before the next native open', async (t) => {
  const fixture = createHarness(t);
  fixture.setNextClient({ closeFailures: 1 });
  await assert.rejects(fixture.read(ENVIRONMENT_A), /fixture_client_close_failed/u);
  assert.equal(fixture.opened.length, 1);
  assert.equal(fixture.opened[0]!.closeCount(), 1);

  const next = await fixture.read(ENVIRONMENT_B);
  assert.equal(next.environmentId, ENVIRONMENT_B);
  assert.equal(fixture.opened.length, 2);
  assert.equal(fixture.opened[0]!.closeCount(), 2);
  assert.equal(fixture.opened[1]!.closeCount(), 1);
});

test('repeated Codex cleanup failure blocks new opens and disposal can retry the retained client', async (t) => {
  const fixture = createHarness(t);
  fixture.setNextClient({ closeFailures: 3 });
  await assert.rejects(fixture.read(ENVIRONMENT_A), /fixture_client_close_failed/u);
  await assert.rejects(fixture.read(ENVIRONMENT_B), /fixture_client_close_failed/u);
  assert.equal(fixture.opened.length, 1);
  assert.equal(fixture.opened[0]!.closeCount(), 2);

  await assert.rejects(fixture.environment.dispose(), /fixture_client_close_failed/u);
  assert.equal(fixture.opened[0]!.closeCount(), 3);
  await fixture.environment.dispose();
  assert.equal(fixture.opened[0]!.closeCount(), 4);
  assert.equal(fixture.opened.length, 1);
});

test('initialization failure and client cleanup failure are both retained for a later retry', async (t) => {
  const fixture = createHarness(t);
  fixture.setNextClient({ failInitialize: true, closeFailures: 1 });
  await assert.rejects(fixture.read(ENVIRONMENT_A), (error: unknown) => {
    if (!(error instanceof AggregateError)) return false;
    const messages = error.errors.map((entry: unknown) => String(entry));
    return messages.some((message) => message.includes('fixture_initialize_failed'))
      && messages.some((message) => message.includes('fixture_client_close_failed'));
  });
  assert.equal(fixture.opened.length, 1);
  assert.equal(fixture.opened[0]!.closeCount(), 1);

  const recovered = await fixture.read(ENVIRONMENT_A);
  assert.equal(recovered.environmentId, ENVIRONMENT_A);
  assert.equal(fixture.opened.length, 2);
  assert.equal(fixture.opened[0]!.closeCount(), 2);
});

test('retiring from the provider-start callback prevents the first native discovery request and still closes the client', async (t) => {
  const fixture = createHarness(t);
  let methodsAtReceipt: readonly (string | null)[] = [];
  await assert.rejects(fixture.read(ENVIRONMENT_A, () => {
    methodsAtReceipt = fixture.opened[0]!.transport.sentMessages.map((message) => 'method' in message ? message.method : null);
    fixture.source.invalidate();
  }));
  assert.deepEqual(methodsAtReceipt, ['initialize', 'initialized']);
  assert.deepEqual(
    fixture.opened[0]!.transport.sentMessages.map((message) => 'method' in message ? message.method : null),
    ['initialize', 'initialized'],
  );
  assert.equal(fixture.opened[0]!.closeCount(), 1);
});
