// ------------------------------------------------------------------------------------------------
//                recordedRead.ts - One process's report read, each of its file passes held at an explicit barrier
// ------------------------------------------------------------------------------------------------
// The session's own reader (reportLearning.ts), its process reporter and its guard, driven directly over one process's record
// (fileAccess.ts), from `start()` (Claude has started). Each file pass starts when the reader starts it, with what has arrived by
// then, but every file-system call it makes waits at that pass's barrier: `files()` opens the barriers of the passes started so
// far and resolves once they have ended and what they set off has run; a pass started later waits for the next `files()`. A read
// before Claude starts records into the same record behind its own barrier, which can let its other files through while the ones
// it names as slow wait (a plugin tree, say); `completed(path)` tells when a call on a path has returned. Before a test ends, its
// read settles: the replies not given come, every pass and read before Claude starts runs, the read ends, and none of it may have
// looked into the account home the provider falls back to without HOME (homeGuard.ts).

import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import type { TestContext } from 'node:test';

import { claudeCodeReportedCredentials, type ClaudeCodeConfigurationContext } from '../../src/node/configuredCredentials.js';
import { createClaudeCodeCredentialGuard } from '../../src/node/credentials.js';
import { claudeCodeLearnedText, type ClaudeCodeLearnedValue } from '../../src/node/credentialVariables.js';
import { createClaudeCodeProcessReporter } from '../../src/node/diagnostics.js';
import { claudeCodeFileRecord, type ClaudeCodeFileRecord } from '../../src/node/fileAccess.js';
import { createClaudeCodeProcessInputs } from '../../src/node/processInputs.js';
import { claudeCodeReportRead } from '../../src/node/reportLearning.js';
import { until } from './realPeer.js';

/** What a release showed, and whether it reported a value still waiting, or fields unavailable. */
export type Released = Readonly<{ shown: string; pending: boolean; fields: boolean }>;
export type ReadContext = Pick<ClaudeCodeConfigurationContext, 'env' | 'cwd' | 'plugins' | 'stores'> & Readonly<{ accountHome?: string }>;

const accountHome = (globalThis as Record<symbol, unknown>)[Symbol.for('agen-ai.accountHome')] as { reads: ReadonlySet<string> };

/** A barrier: closed until `open()`. */
function barrier(): Readonly<{ opened: Promise<void>; open: () => void }> {
  let open = () => undefined as void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

/** What a held pass's file-system call on `path` waits for. */
type Gate = (path: string) => Promise<void>;
const held = new AsyncLocalStorage<Gate>();
const GATED = ['open', 'stat', 'lstat', 'readdir', 'realpath', 'statfs', 'readFile'] as const;

/** What each driver of the test's process tracks: every path a call has returned on, and those opened to be read. */
const trackers = new Set<Readonly<{ completed: Set<string>; opened: Set<string> }>>();

/**
 * Every file-system call the reader makes inside a held pass waits at its gate; each path a call has returned on joins the trackers
 * of the drivers alive. Installed once for the test process.
 */
function holdFileCalls(t: TestContext, completed: Set<string>, opened: Set<string>): void {
  const tracker = { completed, opened };
  trackers.add(tracker);
  t.after(() => { trackers.delete(tracker); });
  const promises = fs.promises as unknown as Record<string, ((...args: unknown[]) => Promise<unknown>) & { held?: true }>;
  if (promises.open!.held) return;
  for (const name of GATED) {
    const original = promises[name]!;
    promises[name] = Object.assign(async function (this: unknown, ...args: unknown[]) {
      const path = typeof args[0] === 'string' ? resolve(args[0]) : undefined;
      await held.getStore()?.(path ?? '');
      try {
        return await Reflect.apply(original, this, args);
      } finally {
        for (const each of trackers) {
          if (path !== undefined) each.completed.add(path);
          if (path !== undefined && (name === 'open' || name === 'readFile')) each.opened.add(path);
        }
      }
    }, { held: true as const });
  }
  syncBuiltinESMExports();
}

/** One process's read: its reporter holding stderr from the start, and its replies, passes and read before Claude starts by hand. */
export function recordedRead(t: TestContext, context: ReadContext) {
  const [completed, opened] = [new Set<string>(), new Set<string>()];
  holdFileCalls(t, completed, opened);
  const record = claudeCodeFileRecord();
  let waiting: { open: () => void; ended: Promise<unknown> }[] = [];
  const prior: { open: () => void; ended: Promise<unknown> }[] = [];
  let settling = false;
  const gated: ClaudeCodeFileRecord = { ...record, record: <Result>(read: () => Promise<Result>) => {
    const { opened, open } = barrier();
    if (settling) open();
    const ended = held.run(() => opened, () => record.record(read));
    waiting.push({ open, ended: ended.catch(() => undefined) });
    return ended;
  } };
  const guard = createClaudeCodeCredentialGuard([], { always: true })!;
  const learned: string[] = [];
  const learn = (values: readonly ClaudeCodeLearnedValue[]) => { guard.learn(values); learned.push(...values.map(claudeCodeLearnedText)); };
  let [pending, fields, shown] = [false, false, ''];
  // The process's inputs, as the session and native read wire them: the report read runs over them, and every release classifies them.
  const inputs = createClaudeCodeProcessInputs(context, learn, gated);
  const reporter = createClaudeCodeProcessReporter({ guard, harnessLogs: [], hold: true, inputs, onValuesPending: () => { pending = true; },
    onFieldsPending: () => { fields = true; }, stderr: (chunk) => { shown += Buffer.from(chunk).toString('utf8'); } });
  const looked = new Set(accountHome.reads);
  /** Each report read of the process, the latest last: the replies it asked for, and its end. */
  const reads: { answers: { S?: (value: unknown) => void; T?: (value: unknown) => void }; finished: Promise<unknown> }[] = [];
  /** A report read begins over the process's inputs (Claude has started, or a later read of the same process), its first pass with it. */
  const begin = () => {
    const answers: (typeof reads)[number]['answers'] = {};
    const query = { getSettings: () => new Promise((resolve) => { answers.T = resolve; }), mcpServerStatus: () => new Promise((resolve) => { answers.S = resolve; }) };
    reads.push({ answers, finished: claudeCodeReportRead(() => query, inputs,
      { status: reporter.statusSettled, waiting: reporter.waiting, read: reporter.reportRead })(() => undefined, () => undefined, learn) });
  };
  const start = () => { if (reads.length === 0) begin(); };
  /** A reply to `read` (the latest), once it has asked for it; resolves once the reader has taken it (and started what it starts). */
  const answer = async (kind: 'S' | 'T', value: unknown, read = (start(), reads.at(-1)!)) => {
    await until(() => read.answers[kind] !== undefined);
    read.answers[kind]!(value);
    await new Promise((resolve) => setImmediate(resolve));
  };
  /** The passes waiting so far run; resolves once they have ended, and one turn of the event loop has run what they set off. */
  const files = async () => {
    const passes = waiting;
    waiting = [];
    for (const pass of passes) pass.open();
    for (const pass of passes) await pass.ended;
    await new Promise((resolve) => setImmediate(resolve));
  };
  let settled: Promise<void> | undefined;
  const settle = () => settled ??= (async () => {
    settling = true;
    for (const read of prior) read.open();
    start();
    for (const read of reads) {
      await answer('S', [], read);
      await answer('T', {}, read);
    }
    while (waiting.length) await files();
    for (const read of prior) await read.ended;
    for (const read of reads) await read.finished;
    assert.deepEqual([...accountHome.reads].filter((entry) => !looked.has(entry)), [], 'the read looked into the account home');
  })();
  t.after(settle);
  return {
    learned: learned as readonly string[],
    /** Whether a file-system call on `path` has returned, and whether one opened it to read it. */
    completed: (path: string) => completed.has(resolve(path)),
    opened: (path: string) => opened.has(resolve(path)),
    start,
    /** A later report read of the same process begins (a pre-prompt read, a reload): later replies answer it. */
    nextRead: begin,
    files,
    /** Everything the process has shown so far. */
    output: () => shown,
    /** The status reply; a reply already given stays as it was. */
    status: (servers: readonly unknown[]) => answer('S', servers),
    settings: (reply: unknown) => answer('T', reply),
    stderr: (text: string) => { reporter.onStderr(text); },
    /**
     * A read before Claude starts into the same record (`plugins`: the ones it knows). Its calls on a path `slow` names wait for
     * `release()`, which resolves at its end; the others wait for `proceed()` too. `stalled()`: a slow call is waiting.
     */
    beforeStart: (plugins: ReadContext['plugins'] = context.plugins, slow: (path: string) => boolean = () => true) => {
      const [fast, rest] = [barrier(), barrier()];
      let stalled = false;
      const ended = held.run((path) => (slow(path) ? (stalled = true, rest.opened) : fast.opened),
        () => record.record(() => claudeCodeReportedCredentials({}, { ...context, ...(plugins ? { plugins } : {}), beforeStart: true }))).then(learn);
      const open = () => { fast.open(); rest.open(); };
      prior.push({ open, ended: ended.catch(() => undefined) });
      return {
        proceed: () => { fast.open(); },
        stalled: () => stalled,
        release: async () => { open(); await ended; await new Promise((resolve) => setImmediate(resolve)); },
      };
    },
    /** The hold released on this side of whatever has come: nothing a held pass reads can complete in the turn before it. */
    release: async (): Promise<Released> => {
      await new Promise((resolve) => setImmediate(resolve));
      await reporter.settle();
      return { shown, pending, fields };
    },
    /** What the process shows of `text` written once everything has come and the read has ended. */
    afterAll: async (text: string) => {
      await settle();
      const from = shown.length;
      reporter.onStderr(text);
      await until(() => shown.length > from);
      return shown.slice(from);
    },
  };
}
