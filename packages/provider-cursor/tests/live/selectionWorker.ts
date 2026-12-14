// ------------------------------------------------------------------------------------------------
//                selectionWorker.ts - Isolated child for the dedicated attended Cursor test
// ------------------------------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import { mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { assertFixtureEnvironment } from '../support/fixtureEnvironment.mjs';
import { isWithin, physicalPath } from '../support/fixturePaths.mjs';
import { installedCursorRelease } from '../support/releaseRecords.js';
import { selectionReceipt, selectionSettings, type SelectionReceipt } from '../support/selectionCases.js';
import { qualifySelection } from '../support/selectionQualification.js';

// A parent may disappear during enrollment or disposal. An IPC error must
// never terminate the worker holding the only remaining cleanup handles.
function notify(message: SelectionReceipt | 'attending' | 'setup_failed') {
  if (!process.connected || !process.send) return;
  const finish = () => {
    if (message === 'attending' || !process.connected) return;
    try { process.disconnect(); } catch { /* The channel already closed. */ }
  };
  try { process.send(message, finish); } catch { finish(); }
}

async function show(url: string) {
  const target = new URL(url);
  if (target.origin !== 'https://cursor.com' || target.username || target.password) throw new Error('Unexpected enrollment origin.');
  const opener = process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  await new Promise<void>((resolve, reject) => {
    const child = spawn(opener, [target.href], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Browser unavailable.')));
  });
  notify('attending');
}

async function run() {
  assertFixtureEnvironment();
  const settings = selectionSettings(process.env);
  if (!settings || physicalPath(homedir()) !== physicalPath(join(tmpdir(), 'home'))
    || (await readdir(homedir())).length !== 0) throw new Error('Fresh enrollment home required.');
  // Let the fixture preload locate the checkout first, then leave it before
  // importing or invoking Cursor. Each prompt gets a separate empty directory.
  process.chdir(tmpdir());
  const sdk = await import('@cursor/sdk');
  if (!isWithin(physicalPath(homedir()), physicalPath(sdk.getDefaultSdkAuthPath()))) throw new Error('Unexpected SDK storage.');
  return qualifySelection({ ...sdk, version: installedCursorRelease() }, settings, tmpdir(), show);
}

// Only the detached cleanup owner waits here. Retry a failed file operation
// without re-entering disposal. Each marker grants one bounded cleanup cycle.
async function waitForStorage(operation: () => Promise<void>) {
  for (;;) {
    try { await operation(); return; }
    catch { await pause(1_000); }
  }
}

async function record(directory: string, receipt: SelectionReceipt) {
  const data = JSON.stringify(selectionReceipt.parse(receipt));
  await waitForStorage(async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, 'receipt.tmp');
    await writeFile(temporary, data, { mode: 0o600 });
    await rename(temporary, join(directory, 'receipt.json'));
  });
}

if (process.send && process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let outcome = await run().catch(() => undefined);
  process.exitCode = outcome?.receipt.stage === 'complete' ? 0 : 1;
  notify(outcome?.receipt ?? 'setup_failed');
  if (outcome?.retryCleanup) {
    const directory = join(tmpdir(), 'cleanup');
    await record(directory, outcome.receipt);
    while (outcome.retryCleanup) {
      await waitForStorage(() => unlink(join(directory, 'retry')));
      outcome = await outcome.retryCleanup();
      await record(directory, outcome.receipt);
    }
  }
}
