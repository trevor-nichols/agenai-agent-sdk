// ------------------------------------------------------------------------------------------------
//                configurationReadIdentity.test.ts - Which file a configuration read read, from the handle that read it
// ------------------------------------------------------------------------------------------------
// A bounded read names the file it read by device and inode (two settings paths naming one file are one candidate). The names
// come from the handle that read the bytes, never from looking the path up again: a file replaced between the read and such a
// lookup would lend its identity to bytes it never held. Both numbers stay exact, as bigints, past 2^53.

import assert from 'node:assert/strict';
import fs, { renameSync, statSync } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';

import { claudeCodeReadBytes } from '../src/node/configurationReads.js';
import { temporaryDirectory } from './support/harness.js';

/** Replaces `target[name]` for the rest of the test, as every importer of the module sees it. */
function patch<Target extends object>(t: TestContext, target: Target, name: keyof Target, replacement: unknown): void {
  const original = target[name];
  (target as Record<keyof Target, unknown>)[name] = replacement;
  syncBuiltinESMExports();
  t.after(() => {
    target[name] = original;
    syncBuiltinESMExports();
  });
}

const identityOf = (path: string) => {
  const facts = statSync(path, { bigint: true });
  return `${facts.dev}:${facts.ino}`;
};

test('the identity is the reading handle\'s: a lookup of the path after it was opened would find another file put there since', async (t) => {
  const root = await temporaryDirectory(t);
  const [path, other] = [join(root, 'settings.json'), join(root, 'other.json')];
  await writeFile(path, '{ "env": { "A": "read" } }');
  await writeFile(other, '{ "env": { "B": "replacement" } }');
  const [read, replacement] = [identityOf(path), identityOf(other)];
  // Once `path` is open, the first lookup of it by name finds `other` renamed over it.
  const opened = new Set<string>();
  let replaced = false;
  const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const [originalOpen, originalStat, originalLstat] = [promises.open!, promises.stat!, promises.lstat!];
  const lookup = (original: (...args: unknown[]) => Promise<unknown>) => async (...args: unknown[]) => {
    if (opened.has(resolve(String(args[0]))) && !replaced) {
      replaced = true;
      renameSync(other, path);
    }
    return original(...args);
  };
  patch(t, promises, 'open', async (...args: unknown[]) => { opened.add(resolve(String(args[0]))); return originalOpen(...args); });
  patch(t, promises, 'stat', lookup(originalStat));
  patch(t, promises, 'lstat', lookup(originalLstat));
  const identities: string[] = [];
  const bytes = await claudeCodeReadBytes(path, {}, (identity) => { identities.push(identity); });
  assert.equal(bytes?.toString('utf8'), '{ "env": { "A": "read" } }');
  assert.deepEqual(identities, [read]);
  assert.notEqual(read, replacement);
});

test('the identity keeps device and inode exact past 2^53', async (t) => {
  const root = await temporaryDirectory(t);
  const path = join(root, 'settings.json');
  await writeFile(path, '{}');
  const handle = await open(path);
  const prototype = Object.getPrototypeOf(handle) as { stat: (options?: { bigint?: boolean }) => Promise<fs.BigIntStats> };
  await handle.close();
  const original = prototype.stat;
  const [dev, ino] = [2n ** 40n + 3n, 2n ** 60n + 1n];
  // The handle reports this device and inode, as bigints when asked for them and as the nearest numbers otherwise.
  patch(t, prototype, 'stat', async function (this: unknown, options?: { bigint?: boolean }) {
    const facts = await original.call(this, { bigint: true });
    const exact = options?.bigint === true;
    return { isFile: () => facts.isFile(), size: exact ? facts.size : Number(facts.size), dev: exact ? dev : Number(dev), ino: exact ? ino : Number(ino) };
  });
  const identities: string[] = [];
  await claudeCodeReadBytes(path, {}, (identity) => { identities.push(identity); });
  assert.deepEqual(identities, ['1099511627779:1152921504606846977']);
});
