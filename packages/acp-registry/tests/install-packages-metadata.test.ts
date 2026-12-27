import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AcpInstallationError } from '../src/node/install/errors.js';
import { readPackageMetadata } from '../src/node/install/packages/metadata.js';
import { runAcpInstallTool } from '../src/node/install/tools/run.js';

for (const reader of ['readPackageMetadata', 'isNodeEntryPoint'] as const) {
  test(`${reader} rejects an actual FIFO without waiting for a writer`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'acp-package-special-file-'));
    try {
      const fifo = join(root, 'native-file');
      execFileSync('mkfifo', [fifo]);
      const probe = join(root, 'probe.mjs');
      const owner = new URL('../src/node/install/packages/metadata.ts', import.meta.url).href;
      // Time the read after Node and the TypeScript loader start. The parent also bounds a stuck child.
      await writeFile(probe, `
        import assert from 'node:assert/strict';
        import { ${reader} } from ${JSON.stringify(owner)};
        const started = performance.now();
        await assert.rejects(${reader}(process.argv[2]), { name: 'AcpInstallationError', code: 'payload_changed' });
        assert.ok(performance.now() - started < 2_000, 'FIFO rejection exceeded the read deadline');
        console.log('payload_changed');
      `);
      const result = await runAcpInstallTool({ executable: process.execPath, args: ['--import', import.meta.resolve('tsx'), probe, fifo], cwd: root,
        env: {}, timeoutMs: 10_000, maxOutputBytes: 4096 });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout.trim(), 'payload_changed');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('native package metadata exceeding its byte ceiling rejects with a stable installation limit error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acp-package-metadata-bound-'));
  try {
    const metadata = join(root, 'package.json');
    await writeFile(metadata, Buffer.alloc(256 * 1024 + 1, ' '));
    await assert.rejects(readPackageMetadata(metadata), (error: unknown) => error instanceof AcpInstallationError && error.code === 'limit_exceeded');
  } finally { await rm(root, { recursive: true, force: true }); }
});
