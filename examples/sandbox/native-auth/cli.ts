// ------------------------------------------------------------------------------------------------
//                cli.ts - One explicit qualification operation per process, with a private display
// ------------------------------------------------------------------------------------------------

import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DockerAccountError } from '@agen-ai/sandbox-docker/node';
import { privateDisplay } from './display.js';
import { openAccounts, qualifyCodexAccount, scope } from './index.js';
import type { LinuxAccountFixture } from './index.js';

async function readReference(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.geteuid?.() || info.nlink !== 1 || info.size !== 36
      || (info.mode & 0o7777) !== 0o600) throw new Error('Invalid reference file.');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

async function run() {
  const [, , path, operation, ...extra] = process.argv;
  if (!path || extra.length || !operation) throw new Error('Expected a trusted fixture file and operation.');
  // The caller creates this local configuration. It contains image and route authority, never a login.
  const config: LinuxAccountFixture = JSON.parse(await readFile(path, 'utf8'));
  const store = openAccounts(config);
  const target = join(config.directory, 'reference');
  if (operation === 'create') {
    const reference = await store.create(scope);
    const file = await open(target, 'wx', 0o600);
    try {
      await file.writeFile(reference);
      await file.sync();
    } finally { await file.close(); }
    return store.inspect(reference);
  }
  const reference = await readReference(target);
  switch (operation) {
    case 'inspect': return store.inspect(reference);
    case 'reconcile': return store.reconcile(reference);
    case 'remove': return store.remove(reference);
    case 'login': case 'work': case 'verify': case 'logout': {
      const display = operation === 'login' ? privateDisplay(process.stderr) : undefined;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.on('SIGINT', cancel);
      process.on('SIGTERM', cancel);
      try {
        return await qualifyCodexAccount(store, reference, {
          purpose: operation, signal: controller.signal, ...(display ? { onChallenge: display } : {}),
        });
      } finally {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
      }
    }
    default: throw new Error('Unknown account operation.');
  }
}

try {
  const result = await run();
  process.stdout.write(JSON.stringify(result) + '\n');
  if ('kind' in result && result.kind === 'failed') process.exitCode = 1;
} catch (error) {
  const reason = error instanceof DockerAccountError ? error.code : 'unavailable';
  process.stdout.write(JSON.stringify({ kind: 'failed', reason }) + '\n');
  process.exitCode = 1;
}
