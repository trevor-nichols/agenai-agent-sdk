// ------------------------------------------------------------------------------------------------
//                writeExecutable.ts - Write a scripted Grok executable - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type ScriptedGrokBuildRecording =
  | 'v1.0.77/native-turn'
  | 'v1.0.77/shell-permission-and-question'
  | 'v1.0.77/plan-mode'
  | 'v1.0.77/subagent-permission';

const quoteShellArgument = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** Writes a new executable that replays Grok traffic without launching the real CLI or touching the network. */
export async function writeScriptedGrokBuildExecutable({
  directory, recording = 'v1.0.77/native-turn', version = '1.0.88',
}: {
  readonly directory: string;
  readonly recording?: ScriptedGrokBuildRecording;
  readonly version?: string;
}): Promise<string> {
  const agent = fileURLToPath(new URL('./scriptedAgent.js', import.meta.url));
  const command = [process.execPath, agent, recording, version].map(quoteShellArgument).join(' ');
  await mkdir(directory, { recursive: true });
  const executable = join(directory, 'grok');
  await writeFile(executable, `#!/bin/sh\nexec ${command} "$@"\n`, { flag: 'wx', mode: 0o700 });
  return executable;
}
