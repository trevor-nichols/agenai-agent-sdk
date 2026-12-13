// ------------------------------------------------------------------------------------------------
//                openingBudget.test.ts - Every read of one opening or probe shares one budget, files included, and warns when late (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { createOpenCodeHarness } from './support/harness.js';

const BUDGET_MS = 3_000;
const held = [{ delayMs: 600_000 }];

async function harnessed(scenario: Readonly<Record<string, unknown>>) {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ events: [], ...scenario } as never, {
    options: { limits: { requestTimeoutMs: BUDGET_MS, serverStartTimeoutMs: 10_000 }, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) },
    driverConfiguration: { credentials: 'harness-login' } });
  return { harness, late: () => diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_catalog_read_late').length };
}

test('a catalog probe whose first configuration read and then agent list OpenCode holds takes one budget, not one per read, '
  + 'and warns', { timeout: 30_000 }, async () => {
  const { harness, late } = await harnessed({ configReads: held, catalogReads: { '/api/agent': held } });
  try {
    const started = performance.now();
    await harness.instance.configuration!.listConfiguration();
    const elapsed = performance.now() - started;
    // Starting OpenCode comes before the budget; two serial reads would take two budgets.
    assert.ok(elapsed < 1.5 * BUDGET_MS, `the probe took ${Math.round(elapsed)} ms`);
    assert.ok(late() > 0, 'a content-free warning says the catalogs were not read');
  } finally {
    await harness.dispose();
  }
});

test('a FIFO at OpenCode\'s model.json never stalls an opening: the file is refused, the opening finishes within its budget, '
  + 'and it warns', { timeout: 30_000 }, async () => {
  const { harness, late } = await harnessed({});
  const state = join(harness.home, '.local', 'state', 'opencode');
  mkdirSync(state, { recursive: true });
  const fifo = join(state, 'model.json');
  execFileSync('mkfifo', [fifo]);
  try {
    const opened = await Promise.race([harness.createSession().then(() => 'opened'), delay(2 * BUDGET_MS).then(() => 'pending')]);
    assert.equal(opened, 'opened');
    assert.ok(late() > 0);
  } finally {
    // A reader that blocked opening the FIFO is let go, so nothing outlives the test.
    try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* no reader waits */ }
    await harness.dispose();
  }
});

test('an agent list OpenCode answers late, or refuses, warns: the opening proceeds without it', { timeout: 30_000 }, async () => {
  for (const reads of [held, [{ status: 503 }]]) {
    const { harness, late } = await harnessed({ catalogReads: { '/api/agent': reads } });
    try {
      await harness.createSession();
      assert.ok(late() > 0, JSON.stringify(reads));
    } finally {
      await harness.dispose();
    }
  }
});
