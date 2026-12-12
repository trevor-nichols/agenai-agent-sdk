// ------------------------------------------------------------------------------------------------
//                harnessScope.test.ts - The scripted OpenCode starts wherever TMPDIR lies, a checkout's `"type": "module"` above it included
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createOpenCodeHarness } from './support/harness.js';

test('the scripted OpenCode, its server passwords recorded, starts under a manifest of "type": "module" as anywhere else', async () => {
  const scope = mkdtempSync(join(tmpdir(), 'module-scope-'));
  writeFileSync(join(scope, 'package.json'), '{ "type": "module" }\n');
  const before = process.env.TMPDIR;
  process.env.TMPDIR = scope;
  try {
    const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { recordServerPasswords: true });
    try {
      await harness.createSession();
      assert.equal(harness.serverPasswords().length, 1);
    } finally {
      await harness.dispose();
    }
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(scope, { recursive: true, force: true });
  }
});

test('normalizing temporary path segments preserves standalone identifiers', async () => {
  const { maskedIdentifier } = await import('./support/differential.js');
  assert.equal(maskedIdentifier('agen-ai-opencode-alpha', []), 'agen-ai-opencode-alpha');
  assert.equal(maskedIdentifier('/work/agen-ai-opencode-z[REDACTED]123/file', []), '/work/<directory>/file');
});
