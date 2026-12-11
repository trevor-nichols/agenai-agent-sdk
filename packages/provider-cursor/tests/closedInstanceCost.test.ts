// ------------------------------------------------------------------------------------------------
//                closedInstanceCost.test.ts - Closed instances leave the host's later async work as fast as before
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test("opening and closing many instances leaves the host process's later async work as fast as before", (t) => {
  const url = (path: string) => new URL(path, import.meta.url).href;
  const host = `
    const { createCursorProviderDriver } = await import(${JSON.stringify(url('../src/node/index.ts'))});
    const { createScriptedCursorSdk, loadCursorFixture } = await import(${JSON.stringify(url('../src/testing/index.ts'))});
    const { definition, fakeKey } = await import(${JSON.stringify(url('./support.ts'))});
    const sdk = createScriptedCursorSdk(await loadCursorFixture());
    const driver = createCursorProviderDriver({ credentials: { apiKey: fakeKey }, settingSources: [], sdk: async () => sdk });
    async function hops() {
      let fastest = Infinity;
      for (let round = 0; round < 3; round++) {
        const started = performance.now();
        for (let hop = 0; hop < 10_000; hop++) await new Promise((resolve) => setImmediate(resolve));
        fastest = Math.min(fastest, performance.now() - started);
      }
      return fastest;
    }
    const before = await hops();
    const cleanups = new Set();
    for (let opened = 0; opened < 2_000; opened++) {
      const instance = await driver.materialize(definition);
      cleanups.add(JSON.stringify(await instance.dispose()));
    }
    process.stdout.write(JSON.stringify({ before, after: await hops(), cleanups: [...cleanups] }));`;
  // Node 24 and later carry AsyncLocalStorage in AsyncContextFrame unless told otherwise; Node 22 walks
  // every enabled storage through async_hooks for each new async resource.
  const major = Number(process.versions.node.split('.')[0]);
  const { AGEN_AI_CURSOR_FIXTURE_PID: _pid, ...env } = process.env;
  const output = execFileSync(process.execPath, [...major >= 24 ? ['--no-async-context-frame'] : [],
    '--import', fileURLToPath(url('./support/isolatedHome.mjs')), '--import', 'tsx', '--input-type=module', '-e', host],
  { cwd: fileURLToPath(url('..')), env, encoding: 'utf8', timeout: 120_000 });
  const { before, after, cleanups } = JSON.parse(output) as { before: number; after: number; cleanups: string[] };
  const measured = `10,000 async hops took ${before.toFixed(0)} ms before 2,000 instances opened and closed, `
    + `and ${after.toFixed(0)} ms after (node ${process.versions.node})`;
  t.diagnostic(measured);
  assert.deepEqual(cleanups, [JSON.stringify({ cleanup: 'completed' })]);
  assert(after < before * 3, measured);
});
