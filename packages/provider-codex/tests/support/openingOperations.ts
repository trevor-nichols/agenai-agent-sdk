import assert from 'node:assert/strict';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerPurpose } from '../../src/node/processTransport.js';
import { codexSessionInput } from './codexHarness.js';
import { waitUntil } from './providerExecutionReader.js';
import type { createSeamsInstance } from './seamsInstance.js';
import { codexTestConfiguration } from './testConfiguration.js';

export const OPERATIONS = ['readiness', 'catalog', 'account', 'quota', 'environment', 'login', 'session'] as const;
export type Operation = (typeof OPERATIONS)[number];
/** The process each operation runs; the others before it only read its scope's configuration. */
export const PURPOSE: Record<Operation, CodexAppServerPurpose> = {
  readiness: 'probe', catalog: 'probe', account: 'probe', quota: 'account_quota', environment: 'environment', login: 'login', session: 'session',
};

async function settled<T>(work: () => T | Promise<T>): Promise<unknown> {
  try {
    return await work();
  } catch (error) {
    return error;
  }
}

export async function runOpeningOperation(operation: Operation, fixture: Awaited<ReturnType<typeof createSeamsInstance>>, stderr: readonly string[]): Promise<unknown> {
  const { instance } = fixture;
  switch (operation) {
    case 'readiness': return settled(() => instance.checkReadiness());
    case 'catalog': return settled(() => instance.configuration!.listConfiguration());
    case 'account': return settled(() => instance.authenticationState!.read());
    case 'quota': {
      const quota = instance.accountQuota as { kind: string; query?: (input: { signal: AbortSignal }) => Promise<unknown> };
      assert.ok(quota.kind === 'query_and_observe' && quota.query);
      return settled(() => quota.query!({ signal: new AbortController().signal }));
    }
    case 'environment': {
      assert.ok(instance.environment.kind !== 'unsupported');
      return settled(() => instance.environment.kind === 'unsupported' ? undefined : instance.environment.readEnvironment({
        signal: new AbortController().signal, environmentId: parseAgentEnvironmentId('codex-operation-environment'),
        workingDirectory: fixture.workingDirectory, configuration: codexTestConfiguration(),
      }));
    }
    case 'login': {
      const authentication = instance.adapter.authentication;
      assert.equal(authentication.kind, 'supported');
      if (authentication.kind !== 'supported') return undefined;
      const outputs: AgentProviderOutput[] = [];
      return settled(async () => {
        for await (const output of authentication.start({ attemptId: 'login-operation', flow: 'device_code' })) {
          outputs.push(output);
          if (output.kind === 'authentication' && output.progress.status === 'awaiting_user') {
            await authentication.cancel({ attemptId: 'login-operation', reason: 'user_requested' });
          }
        }
        return outputs;
      });
    }
    case 'session': return settled(async () => {
      const session = await instance.adapter.createSession(codexSessionInput(fixture));
      // An application's close releases the hold at once; the session's read answers first here.
      await waitUntil(() => stderr.length > 0, "the session's held stderr", 2_000);
      await session.close({ reason: 'other' });
      return session;
    });
  }
}
