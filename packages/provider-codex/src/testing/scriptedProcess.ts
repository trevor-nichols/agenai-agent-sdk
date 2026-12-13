// ------------------------------------------------------------------------------------------------
//                scriptedProcess.ts - An in-process stand-in for `codex app-server` over stdio
// ------------------------------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

import type { CodexAppServerProcess } from '../node/processTransport.js';
import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage } from '../node/protocol.js';

export interface ScriptedCodexProcess {
  /** Pass to the driver's `spawn` (directly or from a spawner that picks processes by purpose). */
  readonly process: CodexAppServerProcess;
  /** Every JSON-RPC message the provider wrote to Codex's stdin, parsed, in order. */
  readonly sentMessages: readonly CodexAppServerOutboundMessage[];
  /** Writes one message to Codex's stdout as Codex would. */
  readonly push: (message: CodexAppServerInboundMessage) => void;
  /** Writes raw bytes to stdout, for framing tests. */
  readonly writeStdout: (line: string) => void;
  readonly writeStderr: (chunk: string | Uint8Array) => void;
  /** Ends the process as if Codex exited on its own. */
  readonly exit: (code: number | null, signal?: NodeJS.Signals | null) => void;
  /** Whether the provider ended the process: Codex shut down when its input ended or broke, or on a signal. */
  readonly killed: () => boolean;
  /** Until the returned function is called, the process ignores the end of its input and every signal, like a Codex that cannot be stopped. */
  readonly ignoreShutdown: () => () => void;
}

/**
 * Messages the provider writes reach `sentMessages` before its write completes; `onMessage` may answer
 * through `push`, and a promise it returns holds the write open until it settles (a slow pipe). Codex
 * reads the provider's reply to its own request only once that write completed, so what `onMessage`
 * does in reaction to such a reply reaches stdout after the write, and never if the write failed.
 * `initialMessages` are already on stdout when the provider starts reading.
 */
export function createScriptedCodexProcess(
  initialMessages: readonly CodexAppServerInboundMessage[] = [],
  onMessage?: (message: CodexAppServerOutboundMessage, process: ScriptedCodexProcess) => void | Promise<void>,
): ScriptedCodexProcess {
  const sent: CodexAppServerOutboundMessage[] = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let pending = '';
  let killed = false;
  let endedWithInput = false;
  let shutdownIgnored = false;
  let exited = false;
  let reactions: (() => void)[] | null = null;
  const act = (action: () => void) => {
    if (reactions) reactions.push(action);
    else action();
  };
  const emitter = new EventEmitter();
  const stdin = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      pending += chunk.toString();
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      const holds: Promise<void>[] = [];
      const afterWrite: (() => void)[] = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        const message = JSON.parse(line) as CodexAppServerOutboundMessage;
        sent.push(message);
        reactions = 'method' in message ? null : afterWrite;
        try {
          const hold = onMessage?.(message, scripted);
          if (hold) holds.push(hold);
        } finally {
          reactions = null;
        }
      }
      const written = (error?: Error) => {
        callback(error);
        if (!error && afterWrite.length > 0) setImmediate(() => { for (const action of afterWrite) action(); });
      };
      if (holds.length === 0) written();
      else void Promise.all(holds).then(() => written(), (error: unknown) => written(error as Error));
    },
    // Codex app-server shuts down once its input ends or its pipe breaks; a writer learns of the break first.
    final(callback) {
      callback();
      inputGone();
    },
    destroy(error, callback) {
      callback(error);
      if (error) setImmediate(inputGone);
    },
  });
  const inputGone = () => {
    if (shutdownIgnored || exited) return;
    endedWithInput = true;
    exit(0);
  };
  const exit = (code: number | null, signal: NodeJS.Signals | null = null) => {
    if (exited) return;
    exited = true;
    queueMicrotask(() => {
      emitter.emit('exit', code, signal);
      stdout.end();
      stderr.end();
      emitter.emit('close', code, signal);
    });
  };
  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 4_242,
    get killed() { return killed; },
    kill(signal?: NodeJS.Signals) {
      if (shutdownIgnored) return true;
      if (killed || exited) return false;
      killed = true;
      exit(null, signal ?? 'SIGTERM');
      return true;
    },
  });
  const scripted: ScriptedCodexProcess = Object.freeze({
    process: child as unknown as CodexAppServerProcess,
    get sentMessages() { return sent; },
    push: (message: CodexAppServerInboundMessage) => act(() => { if (!exited) stdout.write(`${JSON.stringify(message)}\n`); }),
    writeStdout: (line: string) => act(() => { if (!exited) stdout.write(line); }),
    writeStderr: (chunk: string | Uint8Array) => act(() => { if (!exited) stderr.write(chunk); }),
    exit: (code: number | null, signal?: NodeJS.Signals | null) => act(() => exit(code, signal)),
    killed: () => killed || endedWithInput,
    ignoreShutdown() {
      shutdownIgnored = true;
      return () => { shutdownIgnored = false; };
    },
  });
  for (const message of initialMessages) scripted.push(message);
  return scripted;
}
