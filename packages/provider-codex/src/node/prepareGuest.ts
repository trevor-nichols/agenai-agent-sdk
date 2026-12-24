// ------------------------------------------------------------------------------------------------
//                prepareGuest.ts - Stage the built-in-only Codex supervisor for a trusted image
// ------------------------------------------------------------------------------------------------

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const files = ['contract.js', 'store.js', 'transport.js', 'session.js', 'entry.js'] as const;

/** Write a new build-context directory to install read-only at /opt/agenai/codex in the guest. */
export async function prepareCodexGuest(directory: string): Promise<void> {
  const modules = await Promise.all(files.map(async (name) => ({
    name, content: await readFile(new URL('./guest/' + name, import.meta.url)),
  })));
  await mkdir(directory, { mode: 0o755 });
  const options = { flag: 'wx', mode: 0o444 } as const;
  await writeFile(join(directory, 'package.json'), '{"type":"module"}\n', options);
  for (const { name, content } of modules) await writeFile(join(directory, name), content, options);
}
