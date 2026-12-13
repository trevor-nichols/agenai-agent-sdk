// ------------------------------------------------------------------------------------------------
//                driver.test.ts - The OpenCode driver's readiness, capabilities and managed content
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentManagedContentCatalog } from '@agen-ai/agent-protocol';

import { createOpenCodeCapabilities } from '../src/index.js';
import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_KEY, until } from './support/harness.js';

/** A directory outside any harness for executables the instance must not find or cannot use. */
async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-driver-')));
  try {
    await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const prompt = (contentId: string, name: string, text: string) => ({
  contentId, revision: 1, kind: 'prompt', source: 'team', status: 'available', name, byteSize: Buffer.byteLength(text),
  digest: { algorithm: 'sha256', value: 'a'.repeat(64) }, invocation: { kind: 'prompt_recipe', prompt: text, confirmation: 'none' },
});

test('readiness reports OpenCode\'s version from `opencode --version` alone, never `opencode serve`, with no credential in the probe', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], version: '2.2.5' });
  try {
    const readiness = await harness.checkReadiness();
    assert.deepEqual([readiness.status, readiness.version], ['ready', '2.2.5']);
    const records = harness.requests();
    assert.deepEqual(records.map((entry) => entry.kind), ['version']);
    const probed = new Set<string>(records[0]?.env);
    assert.deepEqual(['APPLICATION_ONLY_VALUE', 'OPENAI_API_KEY', 'OPENCODE_PASSWORD'].map((name) => probed.has(name)), [true, false, false]);
  } finally {
    await harness.dispose();
  }
});

test('without an OpenCode executable, configured or on PATH, readiness is missing_executable / opencode_binary_not_found and each failed discovery is reported once', async () => {
  await withDirectory(async (directory) => {
    const emptyPath = join(directory, 'empty-bin');
    mkdirSync(emptyPath);
    for (const driverConfiguration of [
      { binaryPath: join(directory, 'missing', 'opencode') },
      { binaryPath: undefined, env: { PATH: emptyPath, HOME: directory } },
    ]) {
      const diagnostics: OpenCodeDiagnostic[] = [];
      const harness = await createOpenCodeHarness({ events: [] }, { driverConfiguration, options: { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) } });
      try {
        const readiness = await harness.checkReadiness();
        assert.deepEqual([readiness.status, readiness.reason?.code], ['missing_executable', 'opencode_binary_not_found'], JSON.stringify(driverConfiguration));
        await assert.rejects(harness.createSession(), { message: 'opencode_provider_unavailable' });
        await harness.instance.configuration!.listConfiguration();
        await until(() => diagnostics.length >= 3, 'readiness, the refused opening and the catalog probe to report');
        await delay(100);
        assert.deepEqual(diagnostics, Array.from({ length: 3 }, () => ({ reasonCode: 'opencode_binary_not_found', exitCode: null, signal: null, stderrBytes: 0 })));
      } finally {
        await harness.dispose();
      }
    }
  });
});

for (const [label, script, reasonCode, exitCode] of [
  ['fails', 'exit 64', 'opencode_version_probe_exited', 64],
  ['prints no version', 'echo "usage: opencode <command>"', 'opencode_version_probe_unparsed', 0],
] as const) {
  test(`an executable whose \`--version\` ${label} is ready with an unknown version and an advisory; only \`opencode serve\` decides an opening`, async () => {
    await withDirectory(async (directory) => {
      const binaryPath = join(directory, 'opencode');
      writeFileSync(binaryPath, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      const diagnostics: OpenCodeDiagnostic[] = [];
      const harness = await createOpenCodeHarness({ events: [] },
        { driverConfiguration: { binaryPath }, options: { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) } });
      try {
        const readiness = await harness.checkReadiness();
        const advisory = (readiness.diagnostics.data as { compatibilityAdvisory?: { code: string } }).compatibilityAdvisory;
        assert.deepEqual([readiness.status, readiness.version, advisory?.code], ['ready', undefined, 'opencode_version_unreported']);
        await assert.rejects(harness.createSession(), { reasonCode: 'opencode_process_exited_during_startup' });
        await until(() => diagnostics.length >= 3, 'both probes and the failed start to report');
        await delay(100);
        assert.deepEqual(diagnostics.map((diagnostic) => [diagnostic.reasonCode, diagnostic.exitCode]),
          [[reasonCode, exitCode], [reasonCode, exitCode], ['opencode_process_exited_during_startup', exitCode]]);
      } finally {
        await harness.dispose();
      }
    });
  });
}

test('an executable whose `--version` never answers is ready with an unknown version once the probe\'s 10 s deadline passes, reported once', { timeout: 40_000 }, async () => {
  await withDirectory(async (directory) => {
    const binaryPath = join(directory, 'opencode');
    writeFileSync(binaryPath, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    const diagnostics: OpenCodeDiagnostic[] = [];
    const harness = await createOpenCodeHarness({ events: [] },
      { driverConfiguration: { binaryPath }, options: { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) } });
    try {
      const readiness = await harness.checkReadiness();
      const advisory = (readiness.diagnostics.data as { compatibilityAdvisory?: { code: string } }).compatibilityAdvisory;
      assert.deepEqual([readiness.status, readiness.version, advisory?.code], ['ready', undefined, 'opencode_version_unreported']);
      await until(() => diagnostics.length > 0, 'the diagnostic');
      await delay(100);
      assert.deepEqual(diagnostics.map((diagnostic) => [diagnostic.reasonCode, diagnostic.exitCode, diagnostic.stdoutBytes]),
        [['opencode_version_probe_timeout', null, 0]]);
    } finally {
      await harness.dispose();
    }
  });
});

test('a materialized instance reports the capabilities createOpenCodeCapabilities() publishes, and its sessions have no managed content', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'] });
  try {
    assert.deepEqual(harness.instance.capabilities, createOpenCodeCapabilities());
    assert.equal((await harness.createSession()).managedContent.kind, 'unsupported');
  } finally {
    await harness.dispose();
  }
});

test('with options.managedContent the capability is supported for that catalog and sessions list exactly it', async () => {
  const managedContent = parseAgentManagedContentCatalog({ revision: 3, entries: [
    prompt('prompt-release-notes', 'Release notes', 'Draft release notes for the changes on this branch.'),
    prompt('prompt-review', 'Review', 'Review the staged changes for defects.'),
  ] });
  const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { options: { managedContent } });
  try {
    assert.deepEqual(harness.instance.capabilities.managedContent, { kind: 'supported', contentKinds: ['prompt'], maxEntries: 2 });
    const port = (await harness.createSession()).managedContent;
    assert.ok(port.kind === 'supported');
    assert.deepEqual(await port.listManagedContent(), managedContent);
  } finally {
    await harness.dispose();
  }
});

for (const [credentials, authentication] of [
  ['harness-login', { route: 'harness_login', connections: 'unknown' }],
  [{ providerEnv: { OPENAI_API_KEY: OPENCODE_TEST_KEY } }, { route: 'provider_env', variables: ['OPENAI_API_KEY'], connections: 'unknown' }],
] as const) {
  test(`readiness before any OpenCode probe reports the ${authentication.route} route with connections unknown, naming variables only`, async () => {
    const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { driverConfiguration: { credentials } });
    try {
      const readiness = await harness.checkReadiness();
      assert.deepEqual([readiness.status, (readiness.diagnostics.data as { authentication?: unknown }).authentication], ['ready', authentication]);
      assert.ok(!JSON.stringify(readiness).includes(OPENCODE_TEST_KEY));
    } finally {
      await harness.dispose();
    }
  });
}
