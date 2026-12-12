// ------------------------------------------------------------------------------------------------
//                authProbeInstance.ts - A Codex instance whose probes report the account the test writes - Dependencies: public driver
// ------------------------------------------------------------------------------------------------

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentInstanceId, parseAgentProviderKey } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import type { CodexInstanceConfiguration } from '../../src/index.js';
import { createCodexProviderDriver, type CodexProviderOptions } from '../../src/node/index.js';
import type { CodexAppServerInboundMessage, CodexJsonValue } from '../../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';
import type { CodexJsonRpcErrorAnswer } from './accountQuotaNativeServer.js';
import { CODEX_TEST_BINARY } from './codexHarness.js';

export interface CodexAuthProbeInstance {
  readonly instance: ValidatedMaterializedAgentProviderInstance;
  /** Every probe process the provider started, in order. */
  readonly probes: readonly ScriptedCodexProcess[];
  readonly dispose: () => Promise<void>;
}

/** Codex's answer to an API-key `account/login/start` and the `account/login/completed` that follows it. */
export interface CodexApiKeyLogin {
  readonly result: CodexJsonValue;
  readonly completed: CodexJsonValue;
}

/** Codex refusing the key; the error text is Codex's own. */
export const CODEX_API_KEY_REFUSED: CodexApiKeyLogin = Object.freeze({
  result: { type: 'apiKey' },
  completed: { loginId: null, success: false, error: 'Incorrect API key provided.' },
});

/** Answers like the scripted app-server, except that `account/read` returns `account` as written, or `accountError`. */
function codexProbeReporting(
  account: CodexJsonValue,
  apiKeyLogin: CodexApiKeyLogin | CodexJsonRpcErrorAnswer | undefined,
  accountError: CodexJsonRpcErrorAnswer | undefined,
): ScriptedCodexProcess {
  const respond = createCodexScriptResponder({});
  return createScriptedCodexProcess([], (message, process) => {
    if ('id' in message && 'method' in message && message.method === 'account/read') {
      const answer = accountError === undefined ? { result: account } : { error: accountError };
      process.push({ id: message.id, ...answer } as CodexAppServerInboundMessage);
      return;
    }
    if (apiKeyLogin && 'code' in apiKeyLogin && 'id' in message && 'method' in message && message.method === 'account/login/start') {
      process.push({ id: message.id, error: apiKeyLogin } as CodexAppServerInboundMessage);
      return;
    }
    if (apiKeyLogin && 'result' in apiKeyLogin && 'id' in message && 'method' in message && message.method === 'account/login/start') {
      process.push({ id: message.id, result: apiKeyLogin.result } as CodexAppServerInboundMessage);
      process.push({ method: 'account/login/completed', params: apiKeyLogin.completed } as CodexAppServerInboundMessage);
      return;
    }
    for (const answer of respond(message)) process.push(answer);
  });
}

/**
 * The harness's recorded probes never name an account's email; here every probe's `account/read`
 * carries whatever identities the test writes, so the provider has something to drop.
 */
export async function createCodexAuthProbeInstance(input: Readonly<{
  account: CodexJsonValue;
  /** How Codex answers an API-key instance's `account/login/start`, or its error; default, the scripted app-server accepts the key. */
  apiKeyLogin?: CodexApiKeyLogin | CodexJsonRpcErrorAnswer;
  /** Codex's error answering `account/read`, instead of `account`. */
  accountError?: CodexJsonRpcErrorAnswer;
  configuration?: CodexInstanceConfiguration;
  options?: Omit<CodexProviderOptions, 'spawn'>;
}>): Promise<CodexAuthProbeInstance> {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-auth-probe-')));
  const probes: ScriptedCodexProcess[] = [];
  const driver = createCodexProviderDriver({
    ...input.options,
    spawn(_command, _args, options) {
      if (options.purpose !== 'probe') throw new Error(`No scripted Codex process for ${options.purpose}.`);
      const probe = codexProbeReporting(input.account, input.apiKeyLogin, input.accountError);
      probes.push(probe);
      return probe.process;
    },
  });
  const instanceId = parseAgentInstanceId('codex-auth-probe');
  const registry = await createAgentProviderRegistry({
    drivers: [driver],
    definitions: [{
      providerKey: parseAgentProviderKey('codex'),
      instanceId,
      driverConfiguration: { binaryPath: CODEX_TEST_BINARY, catalogWorkingDirectory: workingDirectory, ...input.configuration },
    }],
  });
  return Object.freeze({
    instance: registry.requireInstance(instanceId),
    probes,
    async dispose() {
      try {
        await registry.dispose();
      } finally {
        await rm(workingDirectory, { recursive: true, force: true });
      }
    },
  });
}
