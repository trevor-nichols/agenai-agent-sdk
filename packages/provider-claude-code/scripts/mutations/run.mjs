import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { MUTATIONS } from './points.mjs';

const source = realpathSync(resolve(import.meta.dirname, '../..'));
const testTimeoutMs = 900_000;
// A mutant's run is bounded by its own point's baseline, measured under the same load: a hang counts as caught.
const mutantTimeFactor = 4;
const mutantTimeFloorMs = 60_000;
let stopChild;
let interrupted;
// Every process a run starts (builds, and test processes whose preloaded guard is itself under mutation) takes its temporary files
// under one base the runner owns, outside any home, whatever TMPDIR the caller has.
let temporaryBase;

function parseArgs(args) {
  let check = false;
  const only = new Set();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--only') {
      const ids = args[++index];
      if (!ids || ids.startsWith('-')) throw new Error('--only requires a comma-separated list of mutation IDs');
      for (const id of ids.split(',')) only.add(id);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      only.add(arg);
    }
  }
  const unknown = [...only].filter((id) => !MUTATIONS.some((point) => point.id === id));
  if (unknown.length) throw new Error(`Unknown mutation IDs: ${unknown.join(', ')}`);
  return { check, only };
}

/** A point's edits: its one file's anchors, or (`edits`) each of several files' own. */
const editsOf = (point) => point.edits ?? [{ file: point.file, old: point.old, new: point.new }];

function inspectEdit(root, edit, issues) {
  const path = join(root, edit.file);
  const original = lstatSync(path, { throwIfNoEntry: false })?.isFile() && realpathSync(path) === path
    ? readFileSync(path)
    : undefined;
  const parts = [edit.old].flat();
  const text = original?.toString('utf8');
  if (text === undefined) {
    issues.push(`${edit.file} is missing or is not a regular file in the package`);
  } else {
    for (const [index, part] of parts.entries()) {
      const count = text.split(part).length - 1;
      if (count !== 1) issues.push(`${edit.file} anchor ${index + 1} occurs ${count} times`);
    }
  }
  const replacements = [edit.new].flat();
  return { path, original, mutant: text && parts.reduce((current, part, index) => current.replaceAll(part, () => replacements[index]), text) };
}

function inspectPoint(root, point) {
  const issues = [];
  const files = editsOf(point).map((edit) => inspectEdit(root, edit, issues));
  if (!statSync(join(root, point.test), { throwIfNoEntry: false })?.isFile()) {
    issues.push(`missing test file ${point.test}`);
  }
  return { files, issues };
}

function report(result) {
  console.log(JSON.stringify(result));
}

function checksum(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function onSignal(signal) {
  interrupted ??= signal;
  process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
  stopChild?.();
}

async function run(cwd, command, args, timeoutMs) {
  if (interrupted) throw new Error(`Interrupted by ${interrupted}`);
  // A separate process group lets cleanup stop the test runner or pnpm and its children together.
  const started = performance.now();
  const child = spawn(command, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...(temporaryBase ? { TMPDIR: temporaryBase } : {}) } });
  let output = '';
  let timedOut = false;
  child.stdout.on('data', (chunk) => { output = `${output}${chunk}`.slice(-1_000_000); });
  stopChild = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') child.kill('SIGKILL');
    }
  };
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; stopChild(); }, timeoutMs);
  try {
    const status = await new Promise((complete, fail) => {
      child.once('error', fail);
      child.once('close', complete);
    });
    if (interrupted) throw new Error(`Interrupted by ${interrupted}`);
    return { status, output, timedOut, durationMs: performance.now() - started };
  } finally {
    clearTimeout(timer);
    stopChild = undefined;
  }
}

function build(cwd) {
  return run(cwd, 'pnpm', ['exec', 'tsup']);
}

/** The test run's exit status, whether its bound stopped it, how long it took, and how many tests the pattern selected (the file's own line is not a test). */
async function test(cwd, { test: file, pattern }, timeoutMs) {
  const { status, output, timedOut, durationMs } = await run(cwd, process.execPath, [
    '--import', './tests/support/homeGuard.ts', '--import', './tests/support/netGuard.ts', '--import', 'tsx', '--test', '--test-force-exit', '--test-timeout=120000',
    '--test-name-pattern', pattern, file,
  ], timeoutMs);
  const selected = output.split('\n').filter((line) => /^[✔✖] /u.test(line) && !line.startsWith(`✔ ${file} (`) && !line.startsWith(`✖ ${file} (`));
  return { status, selected: selected.length, timedOut, durationMs };
}

async function runMutation(copy, point) {
  const { files, issues } = inspectPoint(copy, point);
  if (issues.length) throw new Error(`${point.id}: ${issues.join('; ')}`);
  const before = files.map(({ original }) => checksum(original));
  const baseline = await test(copy, point, testTimeoutMs);
  const mutantTimeoutMs = Math.min(testTimeoutMs, Math.max(mutantTimeFloorMs, Math.ceil(mutantTimeFactor * baseline.durationMs)));
  let mutated;
  let built;
  let checksumMatches;
  try {
    for (const { path, mutant } of files) writeFileSync(path, mutant);
    built = (await build(copy)).status === 0;
    if (built) mutated = await test(copy, point, mutantTimeoutMs);
  } finally {
    for (const { path, original } of files) writeFileSync(path, original);
    checksumMatches = files.every(({ path }, index) => checksum(readFileSync(path)) === before[index]);
  }
  // A pattern that selects no test passes vacuously, and a mutant that does not build proves nothing.
  return {
    mutation: point.id,
    test: `${point.test} /${point.pattern}/`,
    baselinePassed: baseline.status === 0 && baseline.selected > 0 && !baseline.timedOut,
    mutantBuilt: built,
    mutantFailed: built && (mutated.timedOut || mutated.status !== 0),
    restoredChecksum: checksumMatches && (await build(copy)).status === 0,
    baselineTimedOut: baseline.timedOut,
    baselineMs: Math.round(baseline.durationMs),
    mutantTimedOut: built && mutated.timedOut,
    mutantTimeoutMs,
  };
}

async function main() {
  const { check, only } = parseArgs(process.argv.slice(2));
  if (check) {
    const broken = MUTATIONS.flatMap((point) => inspectPoint(source, point).issues.map((issue) => `${point.id}: ${issue}`));
    for (const issue of broken) console.error(issue);
    report({ all: broken.length === 0, count: MUTATIONS.length });
    return broken.length === 0;
  }

  const selected = MUTATIONS.filter(({ id }) => !only.size || only.has(id));
  const points = selected.filter(({ id, platform }) => {
    if (!platform || platform === process.platform) return true;
    report({ mutation: id, skipped: true, platform });
    return false;
  });
  const results = [];
  if (points.length) {
    const name = process.env.MUTANT_DIR ?? '.mutant-claude-code';
    if (!name || name === '.' || name === '..' || name !== basename(name)) {
      throw new Error('MUTANT_DIR must be a sibling directory name');
    }
    const copy = join(dirname(source), name);
    // Claim a new directory so cleanup cannot delete another checkout or run's copy.
    mkdirSync(copy);
    temporaryBase = mkdtempSync(join(realpathSync('/tmp'), 'agen-ai-mutations-'));
    report({ temporaryBase });
    try {
      cpSync(source, copy, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (path) => !['dist', '.turbo'].includes(basename(path)),
      });
      if ((await build(copy)).status !== 0) throw new Error('Initial build failed in the mutation copy');
      for (const point of points) {
        const result = await runMutation(copy, point);
        results.push(result);
        report(result);
      }
    } finally {
      rmSync(copy, { recursive: true, force: true });
      rmSync(temporaryBase, { recursive: true, force: true });
    }
  }
  const all = results.every(({ baselinePassed, mutantBuilt, mutantFailed, restoredChecksum }) =>
    baselinePassed && mutantBuilt && mutantFailed && restoredChecksum);
  report({ all, count: results.length });
  return all;
}

process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);
try {
  if (!await main()) process.exitCode ??= 1;
} catch (error) {
  console.error(error.message);
  process.exitCode ??= 1;
}
