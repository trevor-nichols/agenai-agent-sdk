// ------------------------------------------------------------------------------------------------
//                displayCredentialInstance.ts - A Codex instance configured with a synthetic API key, through the public driver - Dependencies: driver, testing
// ------------------------------------------------------------------------------------------------

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentInstanceId, parseAgentProviderKey } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic, ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { createCodexProviderDriver } from '../../src/node/index.js';
import type { CodexAppServerPurpose } from '../../src/node/processTransport/contracts.js';
import type { CodexAppServerInboundMessage, CodexAppServerRequest } from '../../src/node/protocol.js';
import {
  createCodexScriptResponder,
  createCodexScriptState,
  createScriptedCodexProcess,
  type CodexRecordedTurn,
} from '../../src/testing/index.js';
import { CODEX_TEST_BINARY } from './codexHarness.js';

/** The instance configuration's key; Codex receives it as `OPENAI_API_KEY`. Synthetic; it ends with its own first character, as some keys do. */
export const CONFIGURED_API_KEY = 'sk-synthetic-configured-0123456789abcdefs';
export const REDACTED = '[REDACTED]';
const SHOWN_MARK = ' ⟨shown⟩';

export type CredentialPolicyCase = Readonly<{ policy?: ProviderDisplayPolicy; shown: (text: string) => string }>;

/** Each policy, recording every value it sees, and what it makes of Codex's text once the key in it was replaced. */
export const CREDENTIAL_POLICIES: Readonly<Record<string, (seen: string[]) => CredentialPolicyCase>> = {
  'no policy': () => ({ shown: (text) => text }),
  'an identity policy': (seen) => ({ policy: (value) => { seen.push(value); return value; }, shown: (text) => text }),
  'a policy that rewrites what it sees': (seen) => ({
    policy: (value, { kind }) => {
      seen.push(value);
      return kind === 'identity' ? value : `${value}${SHOWN_MARK}`;
    },
    shown: (text) => `${text}${SHOWN_MARK}`,
  }),
};

export interface CredentialInstanceInput {
  readonly policy?: ProviderDisplayPolicy;
  readonly turn?: CodexRecordedTurn;
  /** Codex's answer to a request, by method, in place of the scripted one. */
  readonly answers?: Readonly<Record<string, (request: CodexAppServerRequest) => CodexAppServerInboundMessage>>;
  /** What the application's launcher throws for a process of this purpose. */
  readonly spawnFailure?: Readonly<{ purpose: CodexAppServerPurpose; error: Error }>;
  /** The error a write of this request to Codex's stdin fails with, as a launcher's broken pipe would. */
  readonly writeFailure?: Readonly<{ method: string; error: Error }>;
  readonly onDiagnostic?: (diagnostic: ProviderDiagnostic) => void;
}

export interface CredentialInstance {
  readonly instance: ValidatedMaterializedAgentProviderInstance;
  readonly workingDirectory: string;
}

export async function withCredentialInstance<T>(
  input: CredentialInstanceInput,
  use: (codex: CredentialInstance) => T | PromiseLike<T>,
): Promise<Awaited<T>> {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-provider-credential-')));
  const state = createCodexScriptState();
  const driver = createCodexProviderDriver({
    ...(input.policy === undefined ? {} : { displayPolicy: input.policy }),
    ...(input.onDiagnostic === undefined ? {} : { onDiagnostic: input.onDiagnostic }),
    spawn(_command, _args, options) {
      if (input.spawnFailure?.purpose === options.purpose) throw input.spawnFailure.error;
      const respond = createCodexScriptResponder(input.turn === undefined ? {} : { turns: [input.turn] }, state);
      return createScriptedCodexProcess([], (message, codex) => {
        if ('method' in message && message.method === input.writeFailure?.method) return Promise.reject(input.writeFailure.error);
        const answer = 'id' in message && 'method' in message ? input.answers?.[message.method] : undefined;
        for (const reply of answer && 'id' in message && 'method' in message ? [answer(message)] : respond(message)) codex.push(reply);
      }).process;
    },
  });
  const instanceId = parseAgentInstanceId('codex-credential');
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [{
    providerKey: parseAgentProviderKey('codex'),
    instanceId,
    driverConfiguration: {
      binaryPath: CODEX_TEST_BINARY, catalogWorkingDirectory: workingDirectory, credentials: { apiKey: CONFIGURED_API_KEY },
    },
  }] });
  try {
    return await use({ instance: registry.requireInstance(instanceId), workingDirectory });
  } finally {
    await registry.dispose();
    await rm(workingDirectory, { recursive: true, force: true });
  }
}
