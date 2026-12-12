// ------------------------------------------------------------------------------------------------
//                ambientTrace.test.ts - Every file OpenCode names under strace is one the census classifies (item 6, round 25)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { openCodeBinaryVersion } from './support/binarySweep.js';
import { launchLoopbackOnly } from './support/loopbackLaunch.js';
import { openCodeTraceBinary, openCodeTracePlaces, openCodeTraceRead, parseOpenCodeTrace } from './support/openCodeTrace.js';

type Entry = readonly [string, string, Readonly<Record<string, number>>, string];
type Items = Readonly<{ paths: Readonly<Record<string, Entry>>; traced: Readonly<Record<string, Entry>> }>;
const CENSUS = JSON.parse(readFileSync(new URL('./support/ambientSweep.json', import.meta.url), 'utf8')) as Items & Readonly<{
  trace: Readonly<{ build: string; reached: Readonly<Record<string, boolean>>; files: Readonly<Record<string, 'found' | 'absent'>> }>;
  /** A later release's items its drift checks found, recorded beside the recorded release's. */
  later: Readonly<Record<string, Partial<Items>>>;
}>;

/** The esbuild `tsx` runs on, which bundles what the trace's child runs. */
const esbuild = () => createRequire(createRequire(import.meta.url).resolve('tsx'))('esbuild') as { buildSync: (options: Readonly<Record<string, unknown>>) => unknown };

/** A census template as a pattern: `*` is any run of characters, `/` included. */
const glob = (template: string) => new RegExp(`^${template.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')).join('.*')}$`, 'u');
/** A swept template names a file only when its last segment keeps three literal characters: one ending in `/tmp/*` covers nothing. */
const pinned = (template: string) => (template.replace(/\/$/u, '').split('/').pop() ?? '').replaceAll('*', '').length >= 3;
/** The templates covering a binary reporting `version`: the recorded release's, and that release's if recorded beside them. */
const templates = (version?: string) => [CENSUS, ...(version === undefined || !CENSUS.later[version] ? [] : [CENSUS.later[version]!])]
  .flatMap(({ paths = {}, traced = {} }) => [...Object.entries(paths).filter(([template, [cls]]) => ['ordinary', 'credential-store'].includes(cls)
    && pinned(template)), ...Object.entries(traced)]).map(([template]) => glob(template));
/** Each traced file no census template covers. */
const lacking = (files: readonly string[], version?: string) => {
  const covering = templates(version);
  return files.filter((file) => !covering.some((template) => template.test(file)));
};
const REACHED = { listening: true, session: true, tools: true, reply: true, plugin: true, cloud: true };

test('the trace reads each call\'s path as strace prints it: against the directory `-y` decodes, a split call by its resumed result, '
  + 'and the run\'s places, pids, ids and generations named', () => {
  const text = [
    '101 execve("/w/bin/opencode", ["/w/bin/opencode", "serve"], 0x7ffd /* 9 vars */) = 0',
    '101 openat(AT_FDCWD</w/run/project>, "/w/run/home/.npmrc", O_RDONLY|O_CLOEXEC) = 12</w/run/home/.npmrc>',
    '101 newfstatat(AT_FDCWD</w/run/project>, "opencode.json", 0x7ffd, 0) = -1 ENOENT (No such file or directory)',
    '102 openat(AT_FDCWD</w/run/project>, "/w/run/xdg-data/opencode/opencode.db", O_RDWR|O_CREAT <unfinished ...>',
    '103 statx(AT_FDCWD</>, "/proc/12345/stat", AT_STATX_SYNC_AS_STAT, STATX_ALL, 0x7f) = 0',
    '102 <... openat resumed>) = 14</w/run/xdg-data/opencode/opencode.db>',
    '101 access("/w/run/xdg-cache/opencode/npm/@a/b@1.0.0/.staging-1795501136293-0f3c2a1e-d73f-4b2c-a9f3-1234567890ab", F_OK) = -1 ENOENT (No such file)',
    '101 openat(12</w/run/home>, ".aws/config", O_RDONLY) = -1 ENOENT (No such file or directory)',
    '101 openat(AT_FDCWD</w/run/project>, "/proc/self/fd/13", O_RDONLY) = 15',
  ].join('\n');
  // Review 38 B: inside a PID namespace strace pads the PID column; a parse that reads no call fails.
  const padded = text.split('\n').map((line) => `   ${line}`).join('\n');
  assert.deepEqual(parseOpenCodeTrace(padded, openCodeTracePlaces('/w/run', '/w/bin/opencode')), parseOpenCodeTrace(text, openCodeTracePlaces('/w/run', '/w/bin/opencode')));
  assert.throws(() => openCodeTraceRead(parseOpenCodeTrace('--- SIGCHLD {si_signo=SIGCHLD} ---\n+++ exited with 0 +++', [])), /read no call/u);
  assert.deepEqual(openCodeTraceRead(parseOpenCodeTrace(text, openCodeTracePlaces('/w/run', '/w/bin/opencode'))), {
    $OPENCODE: 'found', '$HOME/.npmrc': 'found', '$PROJECT/opencode.json': 'absent', '$XDG_DATA_HOME/opencode/opencode.db': 'found', '/proc/*/stat': 'found',
    '$XDG_CACHE_HOME/opencode/npm/@a/b@1.0.0/.staging-*-*': 'absent', '$HOME/.aws/config': 'absent', '/proc/self/fd/*': 'found' });
});

test('every file the recorded trace saw, offline through startup, a session running its tools, an npm plugin install and a Vertex '
  + 'route, is one the census classifies, and every traced template covers one it saw', () => {
  const files = Object.keys(CENSUS.trace.files);
  assert.deepEqual(CENSUS.trace.reached, REACHED);
  assert.deepEqual(lacking(files), []);
  for (const template of Object.keys(CENSUS.traced)) assert.ok(files.some((file) => glob(template).test(file)), template);
});

test('review 19\'s cloud route: the recorded Vertex session read the credential file GOOGLE_APPLICATION_CREDENTIALS names and the subject '
  + 'token its nested source names, each a Google credential store the census classifies', () => {
  for (const file of ['$GOOGLE_APPLICATION_CREDENTIALS', '$GOOGLE_SUBJECT_TOKEN_FILE']) {
    assert.equal(CENSUS.trace.files[file], 'found', file);
    assert.deepEqual(CENSUS.traced[file]?.slice(0, 2), ['credential-store', 'google-store'], file);
  }
});

const binary = openCodeTraceBinary();
const runs = (command: string, args: readonly string[]) => spawnSync(command, args, { stdio: 'ignore' }).status === 0;
const skip = process.platform !== 'linux' ? 'strace traces on Linux only'
  : binary === undefined ? 'no Linux OpenCode named by AGEN_AI_OPENCODE_TRACE_BINARY'
    : !runs('strace', ['-V']) ? 'no strace'
      : !runs('bwrap', ['--dev-bind', '/', '/', '--unshare-net', 'true']) ? 'no loopback-only network namespace (bwrap --unshare-net)' : false;

test('the installed OpenCode, traced offline through startup, a session running its tools, an npm plugin install and a Vertex route, '
  + 'names no file the census lacks', { skip, timeout: 420_000 }, async () => {
  const root = mkdtempSync(join(process.env.AGEN_AI_OPENCODE_TRACE_ROOT ?? tmpdir(), 'agen-ai-opencode-trace-'));
  try {
    const out = join(root, 'trace.json');
    // The launcher binds no checkout (item 12): the trace and its home guard run bundled from the trace's own root.
    const bundle = (entry: string, name: string) => {
      const outfile = join(root, 'bundle', name);
      esbuild().buildSync({ entryPoints: [fileURLToPath(new URL(entry, import.meta.url))], bundle: true, platform: 'node', format: 'esm', outfile, logLevel: 'silent' });
      return outfile;
    };
    // Through the loopback launcher (item 12): loopback only, and no host socket nor a shared `/tmp` it could leave work in.
    const launch = launchLoopbackOnly(process.execPath, ['--import', bundle('./support/isolatedHome.mjs', 'isolatedHome.mjs'),
      bundle('./support/openCodeTrace.ts', 'openCodeTrace.mjs'), binary!, join(root, 'run'), out], { stdio: ['ignore', 'ignore', 'pipe'] },
      // The trace's own root, under the temporary root by default, which the sandbox otherwise leaves out (review 29 B).
      [root]);
    let stderr = '';
    launch.child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => launch.child.kill('SIGKILL'), 400_000);
    const status = await new Promise<number | null>((resolve) => launch.child.once('close', (code) => resolve(code)));
    clearTimeout(timer);
    assert.equal(status, 0, stderr.slice(-4_000));
    const trace = JSON.parse(readFileSync(out, 'utf8')) as { files: Record<string, string>; reached: Record<string, boolean>; log: string };
    assert.deepEqual(trace.reached, REACHED, trace.log.slice(-2000));
    assert.deepEqual(lacking(Object.keys(trace.files), openCodeBinaryVersion(readFileSync(binary!).toString('latin1'))), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
