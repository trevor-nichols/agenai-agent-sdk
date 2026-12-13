// ------------------------------------------------------------------------------------------------
//                proof.mjs - Packed scripted Cursor session contract
// ------------------------------------------------------------------------------------------------

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { runAgentHostConsumer } from '../agent-host/proof.mjs';

export async function runCursorProviderConsumer({ repoRoot, providerRoot, tempRoot, artifacts, run }) {
  const resolve = createRequire(join(repoRoot, providerRoot, 'package.json')).resolve;
  const peer = JSON.parse(await readFile(join(dirname(resolve('@cursor/sdk')), '../../package.json'), 'utf8'));
  return runAgentHostConsumer({
    repoRoot, tempRoot, artifacts, run,
    packages: [
      '@agen-ai/validation', '@agen-ai/agent-protocol', '@agen-ai/agent-runtime',
      '@agen-ai/agent-host', '@agen-ai/provider-kit', '@agen-ai/provider-cursor',
    ],
    additionalDependencies: { '@cursor/sdk': peer.version },
    // Cursor's SDK declares explicit undefined members in stubs implementing optional properties.
    skipLibCheck: true,
    example: { name: 'cursor-native', directory: 'scripts/architecture/agent-sdk-consumers/cursor', entry: 'session.ts' },
    expectedReport: {
      example: 'cursor-native', outcome: 'completed', approval: 'unsupported',
      items: ['reasoning', 'assistant_message', 'dynamic_tool_call', 'file_change', 'dynamic_tool_call',
        'reasoning', 'reasoning', 'assistant_message', 'command_execution', 'collaboration_tool_call', 'assistant_message'],
      commandOutput: 'cursor-smoke\n', subagents: ['Confirm fixture color'],
      inputTokens: { kind: 'at_least', value: 35365, reasons: ['coverage_unknown'] }, requests: 0,
    },
  });
}
