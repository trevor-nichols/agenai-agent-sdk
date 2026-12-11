// ------------------------------------------------------------------------------------------------
//                matrixInstance.ts - One Codex instance for the matrix, whose scripted Codex can frame one answer differently - Dependencies: driver, testing
// ------------------------------------------------------------------------------------------------

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentInstanceId, parseAgentProviderKey } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import { createCodexProviderDriver } from '../../src/node/index.js';
import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage } from '../../src/node/protocol.js';
import {
  createCodexScriptResponder,
  createCodexScriptState,
  createScriptedCodexProcess,
  type CodexRecordedTurn,
  type ScriptedCodexProcess,
} from '../../src/testing/index.js';
import { CODEX_TEST_BINARY } from './codexHarness.js';

const MATRIX_API_KEY = 'sk-matrix-synthetic-0123456789abcdef';

/** How a session's Codex writes one of its messages, given the provider message it answers, if any. */
export type MatrixFraming = (message: CodexAppServerInboundMessage, answers?: CodexAppServerOutboundMessage) => CodexAppServerInboundMessage;

export interface MatrixProcess {
  readonly codex: ScriptedCodexProcess;
  /** Every message this Codex wrote, as it wrote it. */
  readonly received: readonly CodexAppServerInboundMessage[];
  /** The exact lines this Codex wrote to the provider's stdout, envelope members included. */
  readonly wire: readonly string[];
}

export interface MatrixInstance {
  readonly instance: ValidatedMaterializedAgentProviderInstance;
  readonly workingDirectory: string;
  /** Every diagnostic the instance reported. */
  readonly callbacks: unknown[];
  readonly processes: readonly MatrixProcess[];
  /** Frames every message of the session processes spawned from now on; one session at a time while set. */
  frameSessions(framing: MatrixFraming | undefined): void;
}

/**
 * Sessions play the recorded turn their prompt names; Codex refuses any other prompt's turn with the
 * scripted responder's own error answer.
 */
export async function withMatrixInstance<T>(
  turnsByPrompt: Readonly<Record<string, CodexRecordedTurn>>,
  use: (codex: MatrixInstance) => Promise<T>,
): Promise<T> {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-provider-matrix-')));
  const callbacks: unknown[] = [];
  const processes: MatrixProcess[] = [];
  let framing: MatrixFraming | undefined;
  const driver = createCodexProviderDriver({
    onDiagnostic: (diagnostic) => { callbacks.push(diagnostic); },
    spawn(_binary, _args, options) {
      const respond = createCodexScriptResponder({ turnsByPrompt, turns: [] }, createCodexScriptState());
      const frame = options.purpose === 'session' ? framing : undefined;
      const received: CodexAppServerInboundMessage[] = [];
      const wire: string[] = [];
      const codex = createScriptedCodexProcess([], (message) => {
        for (const reply of respond(message)) {
          const framed = frame ? frame(reply, 'id' in reply && !('method' in reply) ? message : undefined) : reply;
          const line = `${JSON.stringify(framed)}\n`;
          received.push(framed);
          wire.push(line);
          codex.writeStdout(line);
        }
      });
      processes.push({ codex, received, wire });
      return codex.process;
    },
  });
  const instanceId = parseAgentInstanceId('codex-matrix');
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [{
    providerKey: parseAgentProviderKey('codex'),
    instanceId,
    driverConfiguration: {
      binaryPath: CODEX_TEST_BINARY, catalogWorkingDirectory: workingDirectory,
      credentials: { apiKey: MATRIX_API_KEY }, env: { PATH: '/usr/bin:/bin', HOME: workingDirectory },
    },
  }] });
  try {
    return await use({
      instance: registry.requireInstance(instanceId), workingDirectory, callbacks, processes,
      frameSessions: (next) => { framing = next; },
    });
  } finally {
    await registry.dispose();
    await rm(workingDirectory, { recursive: true, force: true });
  }
}
