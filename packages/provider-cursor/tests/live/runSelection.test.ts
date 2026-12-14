// ------------------------------------------------------------------------------------------------
//                runSelection.test.ts - Explicitly attended, isolated Cursor SDK selection proof
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fixtureEnvironment, fixtureEnvironmentPreload, fixtureScratchRoot } from '../support/fixtureEnvironment.mjs';
import { selectionReceipt, selectionSettings, type SelectionReceipt } from '../support/selectionCases.js';

const settings = selectionSettings(process.env);
test('attended Cursor SDK browser login and original execution selection', { skip: !settings }, async t => {
  assert(settings);
  const scratch = await realpath(await mkdtemp(join(fixtureScratchRoot, 'cursor-selection-')));
  let receipt: SelectionReceipt | undefined;
  let launched = false;
  try {
    const env = fixtureEnvironment(join(scratch, 'home'), scratch, {
      AGEN_AI_LIVE_SMOKE: '1', AGEN_AI_LIVE_SMOKE_PROVIDERS: 'cursor_sdk',
      AGEN_AI_LIVE_SMOKE_CREDENTIALS: 'harness-login', AGEN_AI_LIVE_SMOKE_LOGIN_FLOW: 'browser',
      AGEN_AI_CURSOR_OWNER_ATTENDING: '1', AGEN_AI_CURSOR_SELECTION_PROOF: '1',
      AGEN_AI_CURSOR_SELECTION_MAX_SENDS: String(settings.maximumSends), AGEN_AI_CURSOR_SELECTION_CASE: settings.mode,
      AGEN_AI_LIVE_SMOKE_MODEL: settings.model,
    });
    // Keep vendor output, exceptions and browser challenges off the test channel.
    const child = fork(new URL('./selectionWorker.ts', import.meta.url), [], {
      env, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: ['--import', fixtureEnvironmentPreload, '--import', import.meta.resolve('tsx')],
    });
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('spawn', () => { launched = true; });
      child.once('error', reject);
      const leaveOwner = () => {
        child.unref();
        child.channel?.unref();
        resolve(null);
      };
      child.once('disconnect', () => {
        if (!receipt && launched) leaveOwner();
      });
      child.on('message', message => {
        if (message === 'attending') t.diagnostic('Finish Cursor SDK enrollment in the local browser.');
        else if (message === 'setup_failed') launched = false;
        else {
          const parsed = selectionReceipt.safeParse(message);
          if (parsed.success) {
            receipt = parsed.data;
            if (receipt.cleanupOwed) leaveOwner();
          }
        }
      });
      child.once('close', resolve);
    });
    if (receipt) t.diagnostic(JSON.stringify(receipt));
    assert(status === 0 && receipt?.stage === 'complete' && receipt.signedOut && receipt.disposed,
      'Cursor qualification did not complete. Check the sanitized stage and cleanup status before another attempt.');
  } finally {
    if (!launched || (!receipt?.cleanupOwed && receipt?.disposed && (!receipt.loginStarted || receipt.signedOut))) {
      await rm(scratch, { recursive: true, force: true });
    } else t.diagnostic('Isolated test storage retained for outstanding cleanup.');
  }
});
