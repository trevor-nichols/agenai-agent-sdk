// ------------------------------------------------------------------------------------------------
//                executable.ts - Writes a `codex` executable that runs the scripted app-server
// ------------------------------------------------------------------------------------------------

import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CodexScript } from './script.js';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Writes `<directory>/codex`, a POSIX shell wrapper that runs the scripted app-server with the current
 * Node.js, plus the script it answers from and the image a recording names. Pass the returned path as
 * the instance's `binaryPath`; no network or credential is used.
 */
export async function writeScriptedCodexExecutable(input: CodexScript & Readonly<{ directory: string }>): Promise<string> {
  const { directory, ...script } = input;
  await mkdir(directory, { recursive: true });
  const imagePath = script.imagePath ?? join(directory, 'generated.png');
  if (script.imagePath === undefined) await writeFile(imagePath, ONE_PIXEL_PNG);
  const scriptPath = join(directory, 'codex-script.json');
  await writeFile(scriptPath, JSON.stringify({ ...script, imagePath }));
  const server = fileURLToPath(new URL('./scriptedAppServer.js', import.meta.url));
  const executable = join(directory, 'codex');
  await writeFile(executable, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(server)} "$@" ${shellQuote(scriptPath)}\n`);
  await chmod(executable, 0o755);
  return executable;
}
