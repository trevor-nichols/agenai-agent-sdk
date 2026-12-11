// ------------------------------------------------------------------------------------------------
//                installedCodexSignals.test.ts - A stop reaches the program a launch runs, whose exit is the launch's, and nothing of the launch outlives it - Dependencies: installedCodex
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import { installedCodexHome, installedCodexListener, loopbackOnly, spawnInstalledCodex, writeInstalledCodexConfig } from './support/installedCodex.js';

/** Records what it gets in `signals.log` in its working directory; ends with 7 a moment after SIGTERM, as Codex ends its own way. */
const STAND_IN = `import { appendFileSync } from 'node:fs';
appendFileSync('signals.log', 'started\\n');
process.on('SIGTERM', () => { appendFileSync('signals.log', 'SIGTERM\\n'); setTimeout(() => process.exit(7), 50); });
setInterval(() => {}, 1_000);
`;

test("a stop sent to a launch reaches the program it runs, which ends the launch with its own exit, with or without a listener's relay, and nothing of the launch outlives it", async (t) => {
  const fixture = await installedCodexHome('codex-signals-');
  t.after(() => fixture.dispose());
  try {
    loopbackOnly('codex', [], fixture);
  } catch (error) {
    assert.match((error as Error).message, /runs only loopback-only/u);
    return;
  }
  await writeInstalledCodexConfig(fixture.codexHome);
  const bin = join(fixture.base, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'standIn.mjs'), STAND_IN);
  await writeFile(join(bin, 'codex'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(bin, 'standIn.mjs'))}\n`);
  await chmod(join(bin, 'codex'), 0o755);
  await writeFile(join(bin, 'package.json'), JSON.stringify({ name: 'codex-stand-in', bin: { codex: 'codex' } }));
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
  t.after(() => { process.env.PATH = path; });
  const log = join(fixture.work, 'signals.log');

  const outcomes: unknown[] = [];
  for (const relayed of [false, true]) {
    const listener = relayed ? await installedCodexListener(fixture, (_request, response) => response.end()) : undefined;
    await writeFile(log, '');
    const launch = spawnInstalledCodex([], { home: fixture.home, codexHome: fixture.codexHome, cwd: fixture.work });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => launch.once('exit', (code, signal) => resolve({ code, signal })));
    for (let waited = 0; !(await readFile(log, 'utf8')).includes('started') && waited < 10_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    launch.kill('SIGTERM');
    const exit = await exited;
    // On Linux the launch leads its group: once it ended, no process of it remains. What its PID namespace's end killed
    // is reaped just after, so the group has two seconds to empty; whatever stays is named.
    let left: false | string = false;
    if (process.platform === 'linux') {
      const present = () => { try { process.kill(-launch.pid!, 0); return true; } catch { return false; } };
      for (let waited = 0; present() && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
      if (present()) left = execFileSync('ps', ['-o', 'pid=,stat=,args=', '-g', String(launch.pid)], { encoding: 'utf8' }).trim();
    }
    outcomes.push({ relayed, exit, seen: (await readFile(log, 'utf8')).trim().split('\n'), left });
    await listener?.close();
  }
  assert.deepEqual(outcomes, [false, true].map((relayed) => ({ relayed, exit: { code: 7, signal: null }, seen: ['started', 'SIGTERM'], left: false })));
});
