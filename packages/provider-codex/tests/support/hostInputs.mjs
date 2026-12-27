// ------------------------------------------------------------------------------------------------
//                hostInputs.mjs - Fixed host paths redirected before scripted provider tests start
// ------------------------------------------------------------------------------------------------

import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Absolute paths the provider reads outside any home: as Codex does, the system layer's folder (its `agents` roles) and
 * google-auth's GKE workload bundle; the `gcloud` it looks for on the replay's `PATH` (`/usr/bin:/bin`); and the
 * absolute paths the census's sites name, as Codex requires; and the homes the tests name under `/home`: the user layer's
 * home, whose file the recorded `config/read` names and the planted surfaces respell, and the `HOME` two scripted
 * instances are given. Never `/home` itself, which holds the account's home and, on GitHub's runners, the checkout. In a
 * replay each lies under the fixture's host root, absent unless a test writes it.
 */
export const CODEX_HOST_INPUTS = ['/etc/codex', '/var/run/secrets', '/usr/bin/gcloud', '/bin/gcloud', '/census',
  '/home/someone', '/home/codex-exit-drain', '/home/codex-diagnostics', '/package.json'];

/** The checkout these tests run from: the nearest directory above them with the workspace marker, as the home guard finds it. */
function checkoutRoot(from) {
  for (let directory = from; ; directory = dirname(directory)) {
    if (fs.existsSync(join(directory, 'pnpm-workspace.yaml'))) return fs.realpathSync(directory);
    if (dirname(directory) === directory) return undefined;
  }
}
const REPOSITORY = checkoutRoot(dirname(fileURLToPath(import.meta.url)));
const ALIASES = CODEX_HOST_INPUTS.flatMap((input) => [input, `/private${input}`]);

// An input that holds or lies in the checkout or an account home would answer it from the fixture, and leaving that
// input out would let a fixture read reach the account, so an overlap stops the run before anything is redirected.
const overlap = (input, path) => input === path || path.startsWith(`${input}/`) || input.startsWith(`${path}/`);
const accountHomes = globalThis[Symbol.for('agen-ai.provider-codex.realHomes')] ?? [];
for (const input of ALIASES) {
  const held = [REPOSITORY, ...accountHomes].find((path) => path !== undefined && overlap(input, path));
  if (held !== undefined) throw new Error(`The host input ${input} overlaps ${held}; give the fixture a path this host does not use.`);
}

const ROOT = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'codex-provider-host-')));
const TEMPORARY = fs.realpathSync(tmpdir());

/** The fixture's own path for `path` under a host input, else undefined. */
export function codexFixtureHostPath(path) {
  const alias = ALIASES.find((input) => path === input || path.startsWith(`${input}/`));
  return alias === undefined ? undefined : join(ROOT, path.replace(/^\/private(?=\/)/u, ''));
}

/** Inside the checkout, or inside a directory of the temporary folder (whose own markers, such as `/tmp/.git`, are the host's). */
function owned(path) {
  const within = (root) => {
    const rest = relative(root, path);
    return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest)) ? rest : undefined;
  };
  if (REPOSITORY !== undefined && within(REPOSITORY) !== undefined) return true;
  const temporary = within(TEMPORARY) ?? within(tmpdir());
  return temporary !== undefined && temporary !== '' && !(temporary.split(sep).length === 1 && temporary.startsWith('.'));
}

const requested = new Set();
const reached = [];
let open = 0;

// Observe attempts before redirection, including missing files and reads inside disposable homes.
const readObserver = new AsyncLocalStorage();
export function observeCodexReads(observer, use) {
  return readObserver.run(observer, use);
}

/** Runs `use` as a replay: until it settles, each host input the provider reads is noted and any other host read recorded. */
export async function withCodexHostInputs(use) {
  open += 1;
  try {
    return await use();
  } finally {
    open -= 1;
  }
}

/** The host inputs replays asked for, and every path a replay read on the host itself. */
export const codexHostReads = () => ({ requested: [...requested].sort(), reached: [...reached] });

function path(value) {
  if (typeof value === 'string') return value;
  if (value instanceof URL && value.protocol === 'file:') return fileURLToPath(value);
  return Buffer.isBuffer(value) ? value.toString() : undefined;
}

function mapped(api, value) {
  const given = path(value);
  if (given === undefined || given.length === 0) return value;
  const absolute = resolve(given);
  readObserver.getStore()?.(api, absolute);
  const fixture = codexFixtureHostPath(absolute);
  if (fixture !== undefined) {
    if (open > 0) requested.add(absolute.replace(/^\/private(?=\/)/u, ''));
    return fixture;
  }
  if (open > 0 && !owned(absolute)) reached.push(`${api} ${absolute}`);
  return value;
}

function wrap(owner, name, label) {
  const original = owner[name];
  if (typeof original !== 'function') return;
  const call = (target, api) => function (first, ...rest) {
    return target.call(this, mapped(api, first), ...rest);
  };
  const wrapped = Object.assign(call(original, `${label}.${name}`), original);
  const native = original.native;
  if (typeof native === 'function') wrapped.native = call(native, `${label}.${name}.native`);
  owner[name] = wrapped;
}

const READS = ['access', 'createReadStream', 'exists', 'lstat', 'open', 'opendir', 'readdir', 'readFile', 'readlink', 'realpath', 'stat', 'statfs', 'watch'];
for (const name of READS) {
  wrap(fs, name, 'fs');
  wrap(fs, `${name}Sync`, 'fs');
  wrap(fs.promises, name, 'fs.promises');
}
syncBuiltinESMExports();

process.on('exit', () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  if (reached.length === 0) return;
  process.stderr.write(`A replay read ${reached.length} host path(s) outside its fixture; map each to the fixture's state:\n`);
  for (const read of new Set(reached)) process.stderr.write(`  ${read}\n`);
  process.exitCode = 1;
});
