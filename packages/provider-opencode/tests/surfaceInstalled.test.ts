// ------------------------------------------------------------------------------------------------
//                surfaceInstalled.test.ts - The installed OpenCode's own routes and event types each have a disposition (item 13, review 28 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { openCodeBinaryVersion } from './support/binarySweep.js';
import { launchLoopbackOnly } from './support/loopbackLaunch.js';
import { installedOpenCode } from './support/signInVariables.js';
import { openCodeDocumentEvents, openCodeDocumentRoutes, SURFACE_INVENTORY as inventory, type SurfaceEntry } from './support/surface.js';

/** A later release's routes and event types, recorded beside the recorded release's inventory, by version. */
const later = (inventory as unknown as { later?: Readonly<Record<string, Readonly<{ operations?: Record<string, SurfaceEntry>; events?: Record<string, SurfaceEntry> }>>> }).later ?? {};
const PASSWORD = 'inventory-password';
const binary = installedOpenCode();

/** The installed OpenCode's own document (`GET /openapi.json`), loopback its only network. */
async function installedDocument(): Promise<unknown> {
  const { child, reach } = launchLoopbackOnly(binary!, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { detached: true,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME!, OPENCODE_PASSWORD: PASSWORD }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => reject(new Error(`OpenCode did not listen: ${text.slice(-500)}`)), 30_000);
      for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
        const found = /listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(text);
        if (found) { clearTimeout(timer); resolve(found[1]!); }
      });
    });
    const answer = await fetch(new URL('/openapi.json', await reach(origin)), { headers: { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}` } });
    return await answer.json();
  } finally {
    try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* already gone */ }
  }
}

test('every route and event type the installed OpenCode documents has a disposition, the recorded release\'s or its own release\'s',
  { skip: binary === undefined && 'no installed OpenCode named by AGEN_AI_OPENCODE_BINARY (a copy outside the real home)', timeout: 90_000 }, async () => {
    const version = openCodeBinaryVersion(readFileSync(binary!).toString('latin1'));
    const own = version === undefined ? {} : later[version] ?? {};
    const document = await installedDocument();
    const routes = openCodeDocumentRoutes(document).filter((route) => !inventory.operations[route] && !own.operations?.[route]);
    const events = openCodeDocumentEvents(document).filter((type) => !inventory.events[type] && !own.events?.[type]);
    assert.deepEqual({ version, routes, events }, { version, routes: [], events: [] });
  });

test('a later release\'s dispositions use the inventory\'s statuses, a supported one naming its test', () => {
  for (const [release, record] of Object.entries(later)) {
    for (const [name, entry] of [...Object.entries(record.operations ?? {}), ...Object.entries(record.events ?? {})]) {
      assert.ok(Object.hasOwn(inventory.statuses, entry.status) && entry.note.length > 0, `${release} ${name}`);
      assert.ok(entry.status !== 'supported' || entry.test, `${release} ${name}`);
    }
  }
});
