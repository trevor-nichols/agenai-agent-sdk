// ------------------------------------------------------------------------------------------------
//                test.mjs - The package's test lanes: Node's own runner on each test file, each file within its lane's file budget
// ------------------------------------------------------------------------------------------------
// Each selected file runs under Node's own test runner, one runner per file: `node <preloads> --test <file>`, which runs the file in
// a process of its own (Node's default process isolation). The runner judges the file as the CLI does, from the file's reported
// events and its exit; it runs every test the file declares, as the CLI does without --test-only. The preloads take effect in the
// file's process, as under the CLI. As many runners run at once as Node's runner would run files (one fewer than the available CPUs).
// The run passes only if every runner exited 0, unsignalled, within its file's budget: a file under tests/exhaustive/ has the
// exhaustive lane's, wherever it is named, and any other file the default lane's.
//
// This process owns each file's deadline through its runner's ChildProcess, from the start until the runner exits. At the budget the
// run fails at once, and SIGKILL is sent to the runner through that handle if it is still running. Node's runner does not stop its
// file's process when it is killed, so that process, like any process a test left behind, is not this launcher's to signal: the job's
// own timeout and teardown end it.
//
// Per-test default: Node 24 gets --test-timeout=60000, which its runner gives each test and hook without a timeout of its own (suites
// get none) while setting no timeout on the file. Node 22 gets none: a Node 22 file process never applies --test-timeout to a test
// (under the CLI the flag capped the whole file instead), so Node 22 has its file budget alone, and Node 24 enforces each test's 60
// seconds on the same tests in every gate.
//
// Output: each runner gets the requested reporters (--test-reporter, --test-reporter-destination, as the CLI takes them), a file
// destination replaced by a scratch file of its own; with none requested, Node's default reporter writes to the runner's stdout. The
// runner's stdout and stderr are scratch files too. Every named destination is opened once, before the first runner starts, by an
// open that never waits: a file is created or emptied, and a FIFO with no reader attached, or any destination that cannot be opened,
// is refused with nothing run. Once a file has settled, in file order, its scratch output is copied to this process's stdout, stderr
// and destinations, followed by this launcher's lines about that file, and then deleted; each write completes before the next, so
// descriptors sharing one open file description keep their order: one pipe, socket or terminal, or one opened file (`> log 2>&1`).
// Two separate opens of one regular file, such as `2>same.log` with `--test-reporter-destination=same.log`, keep separate offsets
// and overwrite each other, as under Node's own runner. Each sink is written by what its descriptor is. Every terminal write, the
// last line's included, is made on one worker thread, so a stalled terminal delays only the output, never the timers and exits that
// decide each file's result; if that thread stops, every terminal sink ends and the run fails. A last line counts the files that
// passed, failed and ran past the budget. If writing output fails, the run fails: no further runner starts, and every started one
// keeps its deadline until it exits. The exit status is set and the scratch removed before the last line is written, so neither
// depends on whether it can be delivered. Arguments: test files (each once, at least one) and those reporter options.
// RR_CLAUDE_FILE_CLOCK opts into a new clock log for release calibration. The launcher passes the import only to its own runners.

import { spawn } from 'node:child_process';
import {
  closeSync, constants, createReadStream, createWriteStream, existsSync, fstatSync, mkdtempSync, openSync, realpathSync, statSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { isatty } from 'node:tty';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

/** The default lane's slowest test file's completed time on Linux at GitHub's concurrency (three files on four CPUs), Node 22 and 24, × 1.5. */
const FILE_BUDGET_MS = 3_134_000;
/** The exhaustive lane's slowest file, `credentialReplay` on Node 24, estimated as the sum of its five test durations (3,945 s; its log has no start-to-exit time), × 1.5. */
const EXHAUSTIVE_FILE_BUDGET_MS = 5_918_000;
const EXHAUSTIVE_FILES = realpathSync(fileURLToPath(new URL('../tests/exhaustive/', import.meta.url))) + sep;
const TEST_TIMEOUT_MS = 60_000;
const PRELOADS = ['./tests/support/homeGuard.ts', './tests/support/netGuard.ts', './tests/support/cleanupCensus.ts', 'tsx'];
const RUNNER = ['--test', ...(Number(process.versions.node.split('.')[0]) >= 24 ? [`--test-timeout=${TEST_TIMEOUT_MS}`] : [])];
const STANDARD = new Set(['stdout', 'stderr']);

function refuse(message) {
  process.stderr.write(`scripts/test.mjs: ${message}\n`);
  process.exit(2);
}

const files = [];
const reporters = [];
const destinations = [];
for (const arg of process.argv.slice(2)) {
  const [, name, value] = /^(--test-reporter(?:-destination)?)=(.+)$/u.exec(arg) ?? [];
  if (name === '--test-reporter') reporters.push(value);
  else if (name === '--test-reporter-destination') destinations.push(value);
  else if (!arg.startsWith('-')) files.push(arg);
  else refuse(`it takes test files and --test-reporter=<name> --test-reporter-destination=<path>, not ${arg}`);
}
if (files.length === 0) refuse('name the test files to run, as the test scripts do (tests/*.test.ts, tests/exhaustive/*.test.ts)');
if (destinations.length !== reporters.length && !(reporters.length === 1 && destinations.length === 0)) {
  refuse('give one --test-reporter-destination for each --test-reporter, as Node\'s runner requires');
}
const named = new Map();
const budgets = new Map();
for (const file of files) {
  const path = existsSync(file) ? realpathSync(file) : resolve(file);
  if (named.has(path)) refuse(`${named.get(path)} and ${file} are the same test file; name each file once`);
  named.set(path, file);
  budgets.set(file, path.startsWith(EXHAUSTIVE_FILES) ? EXHAUSTIVE_FILE_BUDGET_MS : FILE_BUDGET_MS);
}
// The CLI's order: it sorts the files it is given.
files.sort();

const outputs = reporters.map((name, index) => ({ name, destination: destinations[index] ?? 'stdout' }));
const preloadArgs = PRELOADS.flatMap((preload) => ['--import', preload]);
const runnerEnv = { ...process.env };
const clockOutput = runnerEnv.RR_CLAUDE_FILE_CLOCK;
delete runnerEnv.NODE_TEST_CONTEXT;
delete runnerEnv.RR_CLAUDE_FILE_CLOCK;
if (clockOutput !== undefined) {
  if (!clockOutput) refuse('name a new file clock destination');
  const clockPath = resolve(clockOutput);
  if (outputs.some(({ destination }) => !STANDARD.has(destination) && resolve(destination) === clockPath)) {
    refuse('give the file clock its own destination');
  }
  try {
    closeSync(openSync(clockPath, 'wx', 0o600));
  } catch (error) {
    refuse(`cannot create the file clock ${clockPath}: ${error.message}`);
  }
  const clock = new URL('./file-clock.mjs', import.meta.url);
  clock.searchParams.set('output', clockPath);
  preloadArgs.unshift(`--import=${clock.href}`);
}
/** Each named destination, opened once before any runner starts: a file is created or emptied as by 'w'; a FIFO with no reader fails
 * the open, which never waits; and what was opened is then judged by its descriptor (`sink`), never by a lookup of the path. */
const DESTINATION_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NONBLOCK;
const opened = new Map();
for (const { destination } of outputs) {
  if (STANDARD.has(destination) || opened.has(destination)) continue;
  try {
    opened.set(destination, openSync(destination, DESTINATION_FLAGS, 0o666));
  } catch (error) {
    let fifo = false;
    try { fifo = error.code === 'ENXIO' && statSync(destination).isFIFO(); } catch { /* Only wording: the open's own error stands. */ }
    refuse(`cannot write the reporter destination ${destination}: ${fifo ? 'a FIFO with no reader' : error.message}`);
  }
}

/** The terminal writer's thread: each chunk's bytes are written in full, waiting out EAGAIN, before the chunk is acknowledged. */
function writeTerminal() {
  const { parentPort } = process.getBuiltinModule('node:worker_threads');
  const { writeSync: write } = process.getBuiltinModule('node:fs');
  const pause = new Int32Array(new SharedArrayBuffer(4));
  parentPort.on('message', ({ id, fd, bytes }) => {
    try {
      for (let offset = 0; offset < bytes.length;) {
        try {
          offset += write(fd, bytes, offset, bytes.length - offset);
        } catch (error) {
          if (error.code !== 'EAGAIN') throw error;
          Atomics.wait(pause, 0, 0, 10);
        }
      }
      parentPort.postMessage({ id });
    } catch (error) {
      parentPort.postMessage({ id, error: { message: error.message, code: error.code } });
    }
  });
}
/** The one terminal writer, started by the first terminal write, serves every terminal sink. If it stops before `finish` ends it,
 * every terminal sink ends with it: the writes it still owed fail, every later write fails at once, and the run fails. */
let terminalWriter;
let terminalStopped;
let sent = 0;
const acknowledgements = new Map();
const terminals = [];
function stopTerminals(error) {
  if (terminalStopped !== undefined) return;
  terminalStopped = error;
  for (const out of terminals) out.destroyed = true;
  for (const acknowledge of acknowledgements.values()) acknowledge(error);
  acknowledgements.clear();
  fail(error);
}
const writerExited = (code) => stopTerminals(new Error(`the terminal writer stopped with code ${code}`));
function startTerminalWriter() {
  const worker = new Worker(`(${writeTerminal})();`, { eval: true });
  worker.on('message', ({ id, error }) => {
    const acknowledge = acknowledgements.get(id);
    acknowledgements.delete(id);
    acknowledge(error === undefined ? undefined : Object.assign(new Error(error.message), { code: error.code }));
  });
  worker.on('error', stopTerminals);
  worker.on('exit', writerExited);
  return worker;
}
/** A terminal: each chunk goes as UTF-8 bytes to the terminal writer, and is done when the writer acknowledges it. */
function terminal(fd) {
  const out = {
    destroyed: false,
    on() { return this; },
    write(chunk, callback) {
      if (terminalStopped !== undefined) {
        queueMicrotask(() => callback(terminalStopped));
        return false;
      }
      terminalWriter ??= startTerminalWriter();
      const id = sent++;
      acknowledgements.set(id, (error) => {
        if (error) out.destroyed = true;
        callback(error);
      });
      terminalWriter.postMessage({ id, fd, bytes: typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk });
      return true;
    },
  };
  terminals.push(out);
  return out;
}
/** A sink by what its descriptor is, for stdout, stderr and every named destination alike. A terminal is written on a worker thread,
 * so no terminal write ever runs on the event loop that supervises the runners. A FIFO or socket gets a non-blocking libuv stream of
 * its own, which queues what the other end cannot take yet, unreferenced so that only pending writes keep this process alive.
 * Anything else, a file, is written through the thread pool. */
function sink(fd, owned) {
  if (isatty(fd)) return terminal(fd);
  const kind = fstatSync(fd);
  if (kind.isFIFO() || kind.isSocket()) return new Socket({ fd, readable: false, writable: true }).unref();
  return createWriteStream(null, { fd, autoClose: owned });
}
/** Where published output goes: this process's stdout and stderr, and each named destination. */
const sinks = new Map([['stdout', sink(1, false)], ['stderr', sink(2, false)],
  ...[...opened].map(([destination, fd]) => [destination, sink(fd, true)])]);
const scratch = mkdtempSync(join(tmpdir(), 'provider-claude-code-test-'));
const scratchFile = (index, part) => join(scratch, `${index}.${part}`);
const runs = files.map((file) => ({ file, settled: false, passed: false, expired: false, published: false, lines: [] }));

function run(index) {
  const entry = runs[index];
  const { file } = entry;
  const reporting = outputs.flatMap(({ name, destination }, slot) => [`--test-reporter=${name}`,
    `--test-reporter-destination=${STANDARD.has(destination) ? destination : scratchFile(index, slot)}`]);
  const stdout = openSync(scratchFile(index, 'stdout'), 'w');
  const stderr = openSync(scratchFile(index, 'stderr'), 'w');
  const child = spawn(process.execPath, [...preloadArgs, ...RUNNER, ...reporting, file],
    { env: runnerEnv, stdio: ['ignore', stdout, stderr] });
  closeSync(stdout);
  closeSync(stderr);
  let spawned = false;
  let signalError;
  child.once('spawn', () => { spawned = true; });

  const settle = (code, signal) => {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(deadline);
    entry.passed = spawned && !entry.expired && code === 0 && signal === null;
    if (spawned && !entry.passed && !entry.expired) {
      entry.lines.push(`${file} failed: its runner ${signal === null ? `exited with code ${code}` : `was ended by ${signal}`}`);
    }
    progress();
  };
  child.on('error', (error) => {
    if (spawned) { signalError = error; return; }
    entry.lines.push(`${file} failed: its runner could not be started: ${error.message}`);
    settle(null, null);
  });
  const deadline = setTimeout(() => {
    entry.expired = true;
    process.exitCode = 1;
    let outcome;
    if (child.exitCode !== null || child.signalCode !== null) {
      outcome = `its runner had already exited (${child.signalCode ?? `code ${child.exitCode}`}), so no signal was sent`;
    } else if (child.kill('SIGKILL')) outcome = 'SIGKILL sent to its runner';
    else outcome = `sending SIGKILL to its runner failed${signalError ? `: ${signalError.message}` : ''}`;
    entry.lines.push(`${file} did not finish within the file budget of ${budgets.get(file)} ms: failed; ${outcome}`);
    settle(child.exitCode, child.signalCode);
  }, budgets.get(file));
  child.once('exit', settle);
}

/** Resolves once the sink has written the chunk, not only accepted it, so that output to two sinks sharing one open file description
 * keeps its order. */
function write(out, chunk) {
  return new Promise((resolve, reject) => { out.write(chunk, (error) => (error ? reject(error) : resolve())); });
}
async function copy(path, out) {
  if (!existsSync(path)) return;
  for await (const chunk of createReadStream(path)) await write(out, chunk);
}

/** Copies a settled file's scratch output where it was asked for, adds this launcher's lines about it, and deletes the scratch. */
async function publish(index) {
  await copy(scratchFile(index, 'stdout'), sinks.get('stdout'));
  await copy(scratchFile(index, 'stderr'), sinks.get('stderr'));
  for (const [slot, { destination }] of outputs.entries()) {
    if (!STANDARD.has(destination)) await copy(scratchFile(index, slot), sinks.get(destination));
  }
  for (const line of runs[index].lines) await write(sinks.get('stderr'), `${line}\n`);
  runs[index].published = true;
  await Promise.all(['stdout', 'stderr', ...outputs.keys()].map((part) => rm(scratchFile(index, part), { force: true })));
}

let started = 0;
let published = 0;
let finishing = false;
let publishing = Promise.resolve();
let outputError;
/** The first failure to write output fails the run: no further runner starts, and each started one keeps its deadline until it exits. */
function fail(error) {
  if (outputError !== undefined) return;
  outputError = error;
  process.exitCode = 1;
  progress();
}
for (const out of sinks.values()) out.on('error', fail);

function progress() {
  while (published < started && runs[published].settled) {
    const index = published++;
    publishing = publishing.then(() => (outputError === undefined ? publish(index) : undefined)).catch(fail);
  }
  if (outputError === undefined && started < files.length) run(started++);
  else if (!finishing && published === started && (started === files.length || outputError !== undefined)) {
    finishing = true;
    publishing = publishing.then(finish);
  }
}

/** The exit status and the scratch's removal, which never wait on output; then the summary, unless stderr's sink is unusable: after
 * an output failure, with the lines of files not yet published before it. */
async function finish() {
  const done = runs.slice(0, started);
  const passed = done.filter((entry) => entry.passed).length;
  const expired = done.filter((entry) => entry.expired).length;
  if (passed !== files.length || outputError !== undefined) process.exitCode = 1;
  await rm(scratch, { recursive: true, force: true });
  let summary = `scripts/test.mjs: ${files.length} test files, ${passed} passed, ${started - passed - expired} failed, `
    + `${expired} past the file budget`;
  if (outputError !== undefined) summary += `, ${files.length - started} not started: writing the output failed (${outputError.message})`;
  const text = [...(outputError === undefined ? [] : done.filter((entry) => !entry.published).flatMap((entry) => entry.lines)), summary]
    .map((line) => `${line}\n`).join('');
  const stderr = sinks.get('stderr');
  if (!stderr.destroyed) await write(stderr, text).catch(fail);
  await Promise.all([...sinks.entries()].filter(([name]) => !STANDARD.has(name)).map(([, out]) => close(out)));
  terminalWriter?.off('exit', writerExited);
  await terminalWriter?.terminate();
}

/** Closes a named destination once its writes are done: a file stream ends; a FIFO's stream is destroyed, since a pipe has no end to
 * shut down; a terminal's descriptor closes with the process. */
function close(out) {
  if (out instanceof Socket) return out.destroy();
  if (out.end === undefined || out.destroyed) return undefined;
  return new Promise((resolve) => { out.end(resolve); });
}

for (let slot = 0; slot < Math.min(Math.max(availableParallelism() - 1, 1), files.length); slot += 1) run(started++);
