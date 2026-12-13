// ------------------------------------------------------------------------------------------------
//                scriptedProcess.ts - In-process Grok executable stand-in - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------

import { PassThrough, Writable } from 'node:stream';
import type { GrokBuildProcess, StartGrokBuildProcessInput } from '../node/nativeProcess.js';
import { connectScriptedGrokBuildPeer } from './peer.js';
import type { GrokBuildPeerMessage, GrokBuildPeerScript } from './recordings.js';

export interface GrokBuildPeer {
  readonly launches: StartGrokBuildProcessInput[];
  readonly received: GrokBuildPeerMessage[];
  readonly terminations: number[];
  readonly processFactory: (input: StartGrokBuildProcessInput) => GrokBuildProcess;
  readonly exit: (code: number) => void;
}

export function createScriptedGrokBuildProcess(script: GrokBuildPeerScript = {}): GrokBuildPeer {
  const launches: StartGrokBuildProcessInput[] = [];
  const received: GrokBuildPeerMessage[] = [];
  const terminations: number[] = [];
  let exitProcess: ((code: number) => void) | undefined;

  const processFactory = (launch: StartGrokBuildProcessInput): GrokBuildProcess => {
    launches.push(launch);
    const input = new PassThrough();
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, done) {
        // Model stdin accepting the frame before a separate process reads and reacts to it.
        setImmediate(() => { done(); input.write(chunk); });
      },
    });
    const stdout = new PassThrough();
    const exit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
    let alive = true;
    const close = connectScriptedGrokBuildPeer({
      input, output: stdout, launch, script,
      onMessage: (message) => received.push(message),
      onError: (error) => { stdout.destroy(error instanceof Error ? error : new Error('The scripted peer failed.')); },
    });
    const finish = (code: number) => {
      if (!alive) return;
      alive = false;
      close();
      stdout.end();
      exit.resolve({ code, signal: null });
    };
    exitProcess = finish;
    return {
      pid: 0, stdin, stdout, exited: exit.promise,
      assertAlive() { if (!alive) throw new Error('grok_build_process_exited'); },
      stderrBytes: () => 0,
      async terminate() {
        terminations.push(terminations.length + 1);
        finish(0);
      },
    };
  };

  return { launches, received, terminations, processFactory, exit: (code) => exitProcess?.(code) };
}
