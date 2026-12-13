// ------------------------------------------------------------------------------------------------
//                spawn.ts - A `spawn` option that runs the scripted Codex in-process
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerProcessSpawner, CodexAppServerProcessSpawnOptions } from '../node/processTransport.js';
import { createCodexScriptResponder, createCodexScriptState } from './responder.js';
import type { CodexScript } from './script.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from './scriptedProcess.js';

export interface ScriptedCodexSpawn {
  readonly spawn: CodexAppServerProcessSpawner;
  /** Every process the provider started, in order, with its purpose and arguments. */
  readonly processes: readonly Readonly<{ args: readonly string[]; options: CodexAppServerProcessSpawnOptions; scripted: ScriptedCodexProcess }>[];
  /** The native turn ids a thread holds, oldest first, as `thread/read` reports them. */
  readonly threadTurns: (threadId: string) => readonly string[];
}

/** Each process answers from the recordings; together they share one thread history. */
export function createScriptedCodexSpawn(script: CodexScript = {}): ScriptedCodexSpawn {
  const state = createCodexScriptState();
  const processes: { args: readonly string[]; options: CodexAppServerProcessSpawnOptions; scripted: ScriptedCodexProcess }[] = [];
  const spawn: CodexAppServerProcessSpawner = (_command, args, options) => {
    const respond = createCodexScriptResponder(script, state);
    const scripted = createScriptedCodexProcess([], (message, process) => {
      const answers = respond(message);
      // Codex reads a reply after the provider's write completes; answers to requests are immediate.
      if ('method' in message) for (const answer of answers) process.push(answer);
      else setImmediate(() => { for (const answer of answers) process.push(answer); });
    });
    processes.push({ args, options, scripted });
    return scripted.process;
  };
  return Object.freeze({
    processes,
    spawn,
    threadTurns: (threadId: string) => state.threads.get(threadId)?.turns.map((turn) => turn.id) ?? [],
  });
}
