// ------------------------------------------------------------------------------------------------
//                proof.mjs - Packed scripted Cursor session contract
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { runAgentHostConsumer } from '../agent-host/proof.mjs';

export async function runCursorProviderConsumer({ repoRoot, providerRoot, tempRoot, artifacts, run }) {
  const manifest = join(repoRoot, providerRoot, 'package.json');
  const resolve = createRequire(manifest).resolve;
  const peer = JSON.parse(await readFile(join(dirname(resolve('@cursor/sdk')), '../../package.json'), 'utf8'));
  const packages = [
    '@agen-ai/validation', '@agen-ai/agent-protocol', '@agen-ai/agent-runtime',
    '@agen-ai/agent-host', '@agen-ai/provider-kit', '@agen-ai/provider-cursor',
  ];
  const { version } = JSON.parse(await readFile(manifest, 'utf8'));
  for (const name of packages) {
    assert.equal(artifacts.find((artifact) => artifact.manifest.name === name)?.manifest.version, version,
      `Expected the coordinated ${name} archive for Cursor.`);
  }
  return runAgentHostConsumer({
    repoRoot, tempRoot, artifacts, run, packages,
    additionalDependencies: { '@cursor/sdk': peer.version },
    // Cursor's SDK declares explicit undefined members in stubs implementing optional properties.
    skipLibCheck: true,
    example: { name: 'cursor-native', directory: 'scripts/architecture/agent-sdk-consumers/cursor', entry: 'session.ts' },
    expectedReport: {
      example: 'cursor-native', completed: true, approvalUnsupported: true, itemsMatched: true,
      commandMatched: true, subagentsMatched: true, usageMatched: true, requests: 0, legacyFactoryCalls: 0,
      controls: { refused: true, creates: 1, sends: 1, replay: 'completed' },
      matches: { recorded: false, synthetic: true, conflict: false, different: false, absent: false, malformed: false },
    },
  });
}
