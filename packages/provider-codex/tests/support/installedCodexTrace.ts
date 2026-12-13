// ------------------------------------------------------------------------------------------------
//                installedCodexTrace.ts - Every file the installed Codex touches through startup, config/read, a thread and an MCP server start - Dependencies: installedCodex
// ------------------------------------------------------------------------------------------------

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { createInterface } from 'node:readline';

import type { TraceRoots } from './ambientTraceRules.js';
import { installedCodexHome, spawnTracedInstalledCodex, writeInstalledCodexConfig } from './installedCodex.js';
import { LAUNCH_BIN } from './linuxLaunchView.js';
import { traceConnects, type TraceConnect } from './traceConnects.js';

/** What Codex's own processes touched, and the programs it started, as raw paths with the roots they lie in. */
export interface InstalledCodexTrace {
  readonly files: readonly string[];
  readonly programs: readonly string[];
  readonly roots: TraceRoots;
  /** Every connect and send of Codex and what it started, its target classified against the trace's throwaway root. */
  readonly connects: readonly TraceConnect[];
}

// Inside a launch's PID namespace PIDs are small, and `strace -f -o` pads its PID column (`12    execve(`).
const FILE_CALL = /^(\d+) +(open|openat|openat2|creat|stat|lstat|newfstatat|statx|access|faccessat|faccessat2|readlink|readlinkat|execve|execveat|chdir|mkdir|mkdirat|unlink|unlinkat|rmdir|rename|renameat|renameat2|link|linkat|symlink|symlinkat|truncate|utimensat|chmod|fchmodat|chown|fchownat|statfs|getxattr|lgetxattr|listxattr|llistxattr|inotify_add_watch|mount)\((.*)$/u;
const SPAWN = /^(\d+) +(?:<\.\.\. )?(?:clone3?|fork|vfork)\b.*= (\d+)/u;
const EXECVE = /^(\d+) +execve\("((?:[^"\\]|\\.)*)"/u;
const EXECVE_RESUMED = /^(\d+) +<\.\.\. execve resumed>.*= (-?\d+)/u;
const RESULT = /= (-?\d+)(?:<[^>]*>)?(?: [A-Z]+ \(.*\))?$/u;
const STRING = /"((?:[^"\\]|\\.)*)"/gu;
const DIR_FD = /^(?:AT_FDCWD|\d+)<((?:[^>\\]|\\.)*)>,\s*$/u;
const TWO_PATHS = new Set(['rename', 'renameat', 'renameat2', 'link', 'linkat', 'symlink', 'symlinkat', 'mount']);

const unescape = (text: string) => text.replace(/\\x([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\\(.)/gu, '$1');

/** What Codex runs as: its binary, its code-mode host, and the launch's `PATH` link a confined launch executes. */
export const codexTracePrograms = (binary: string): ReadonlySet<string> =>
  new Set([binary, join(binary, '..', 'codex-code-mode-host'), join(LAUNCH_BIN, 'codex')]);

/**
 * Codex's own processes are those whose program at the time is one of `codexPrograms`: a process's program is the last
 * one it ran before the line, else its parent's when it was cloned, as the whole trace shows, since a thread's first
 * lines can come before its parent's clone returns. A child that runs another program (a shell, git, an MCP server)
 * counts by that program alone. A path relative to a directory descriptor is joined to the directory `-y` names.
 */
export function parseCodexTrace(text: string, codexPrograms: ReadonlySet<string>): Pick<InstalledCodexTrace, 'files' | 'programs'> {
  const lines = text.split('\n');
  const parent = new Map<string, readonly [string, number]>();
  const execs = new Map<string, [number, string][]>();
  const pending = new Map<string, string>();
  for (const [index, line] of lines.entries()) {
    const spawned = SPAWN.exec(line);
    if (spawned) parent.set(spawned[2]!, [spawned[1]!, index]);
    const exec = EXECVE.exec(line);
    if (exec) {
      const path = unescape(exec[2]!);
      if (line.endsWith('<unfinished ...>')) pending.set(exec[1]!, path);
      else if (RESULT.exec(line)?.[1] === '0') (execs.get(exec[1]!) ?? execs.set(exec[1]!, []).get(exec[1]!)!).push([index, path]);
    }
    const resumed = EXECVE_RESUMED.exec(line);
    if (resumed && pending.has(resumed[1]!)) {
      if (resumed[2] === '0') (execs.get(resumed[1]!) ?? execs.set(resumed[1]!, []).get(resumed[1]!)!).push([index, pending.get(resumed[1]!)!]);
      pending.delete(resumed[1]!);
    }
  }
  const programAt = (pid: string, index: number, depth = 0): string | undefined => {
    const ran = (execs.get(pid) ?? []).filter(([at]) => at < index).at(-1);
    if (ran) return ran[1];
    const from = parent.get(pid);
    return from && depth < 64 ? programAt(from[0], from[1], depth + 1) : undefined;
  };
  const files = new Set<string>();
  const programs = new Set<string>();
  for (const [pid, ran] of execs) {
    for (const [index, path] of ran) if (codexPrograms.has(programAt(pid, index) ?? path)) programs.add(path);
  }
  for (const [index, line] of lines.entries()) {
    const call = FILE_CALL.exec(line);
    // A program Codex runs counts from the line after its execve, so the execve itself is Codex's.
    if (!call || !codexPrograms.has(programAt(call[1]!, index) ?? '')) continue;
    const args = call[3]!;
    for (const match of args.matchAll(STRING)) {
      const raw = unescape(match[1]!);
      const before = DIR_FD.exec(args.slice(0, match.index).split(/,\s*(?=(?:AT_FDCWD|\d+)<)/u).at(-1) ?? '');
      files.add(raw.startsWith('/') || !before ? posix.normalize(raw) : posix.join(unescape(before[1]!), raw));
      if (!TWO_PATHS.has(call[2]!)) break;
    }
  }
  return { files: [...files].sort(), programs: [...programs].sort() };
}

/** A traced run: Codex's configuration and files (`{{HOME}}` and `{{WORK}}` filled), what runs before Codex on `PATH`, and a turn. */
export interface TraceScenario {
  readonly name: string;
  readonly config: string;
  readonly files?: Readonly<Record<string, string>>;
  /** Directories under the home put first on Codex's `PATH`; a file there is made executable. */
  readonly pathBefore?: readonly string[];
  /** A turn after the thread starts, which every failed connect and send keeps from any network. */
  readonly turn?: boolean;
  /** Programs under the home the scenario exists to have Codex run, itself or through a shell; a trace without them fails. */
  readonly runs?: readonly string[];
}

const LOCAL = 'model = "census-model"\nmodel_provider = "local"\n[model_providers.local]\nname = "Local"\nbase_url = "http://127.0.0.1:9/v1"\nwire_api = "responses"\n';
const PEM = (kind: string) => `-----BEGIN ${kind}-----\ntest-value-0000-trace-${kind.toLowerCase().replace(' ', '-')}\n-----END ${kind}-----\n`;
export const TRACE_SCENARIOS: readonly TraceScenario[] = [
  { name: 'startup, config/read, thread/start with a stdio MCP server that never answers and an HTTP one at a closed port',
    config: `${LOCAL}[mcp_servers.census_stdio]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ["-e", "setTimeout(() => {}, 4000)"]\n[mcp_servers.census_http]\nurl = "http://127.0.0.1:9/mcp"\n` },
  { name: 'a Bedrock turn over a profile whose credential_process the AWS chain runs, beside a credentials file', turn: true, runs: ['bin/aws-credential'],
    config: 'model = "census-model"\nmodel_provider = "amazon-bedrock"\n[model_providers.amazon-bedrock.aws]\nprofile = "census"\nregion = "us-east-1"\n',
    files: { '.aws/config': '[profile census]\ncredential_process = {{HOME}}/bin/aws-credential\nregion = us-east-1\n',
      '.aws/credentials': '[other]\naws_access_key_id = test-value-0000-trace-key-id\naws_secret_access_key = test-value-0000-trace-secret\n',
      'bin/aws-credential': '#!/bin/sh\necho \'{"Version":1,"AccessKeyId":"test-value-0000-trace-key-id","SecretAccessKey":"test-value-0000-trace-secret"}\'\n' } },
  { name: 'a Vertex turn on the built-in gcp provider, whose token Codex asks a stand-in gcloud on PATH for', turn: true, pathBefore: ['bin'], runs: ['bin/gcloud'],
    config: 'model = "census-model"\nmodel_provider = "gcp"\n[model_providers.gcp]\nbase_url = "http://127.0.0.1:9/v1"\nproject_id = "census"\nlocation = "us-central1"\n',
    files: { 'bin/gcloud': '#!/bin/sh\necho test-value-0000-trace-gcloud-token\n' } },
  { name: 'a turn with CODEX_HOME/.env, an agent role file and a declared role, a cached plugin and its MCP server', turn: true,
    config: `${LOCAL}[agents.reviewer]\ndescription = "Reviewer"\nconfig_file = "{{HOME}}/roles/reviewer.toml"\n[plugins."censusplug@census-mkt"]\nenabled = true\n`,
    files: { '.codex/.env': 'CENSUS_TRACE=test-value-0000-trace-env\n', '.codex/agents/helper.toml': 'description = "Helper"\n', 'roles/reviewer.toml': 'description = "Reviewer"\n',
      '.codex/plugins/cache/census-mkt/censusplug/1.0.0/.codex-plugin/plugin.json': '{"name":"censusplug","version":"1.0.0"}',
      '.codex/plugins/cache/census-mkt/censusplug/1.0.0/.mcp.json': '{"mcpServers":{"census_plugin":{"url":"http://127.0.0.1:9/plugin"}}}' } },
  { name: 'an OTLP exporter with a TLS client certificate and key, which Codex reads as it starts and refuses as fake',
    config: `${LOCAL}[otel.exporter.otlp-grpc]\nendpoint = "https://127.0.0.1:9"\n[otel.exporter.otlp-grpc.tls]\nclient-certificate = "{{HOME}}/otel.pem"\nclient-private-key = "{{HOME}}/otel.key"\n`,
    files: { 'otel.pem': PEM('CERTIFICATE'), 'otel.key': PEM('PRIVATE KEY') } },
];

/**
 * The installed Codex under `strace -f` in a pinned, blackholed throwaway home, every connect and send failed: it starts,
 * answers `config/read`, starts a thread with `scenario`'s configuration and files, runs its turn if it has one, and
 * closes when its input ends.
 */
export async function installedCodexTrace(traceFile: string, codexBinary: string, scenario: TraceScenario = TRACE_SCENARIOS[0]!): Promise<InstalledCodexTrace> {
  const scope = await installedCodexHome('codex-trace-');
  const { home, codexHome, work } = scope;
  const fill = (text: string) => text.replaceAll('{{HOME}}', home).replaceAll('{{WORK}}', work);
  await writeInstalledCodexConfig(codexHome, fill(scenario.config));
  for (const [path, content] of Object.entries(scenario.files ?? {})) {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), fill(content), { mode: path.startsWith('bin/') ? 0o755 : 0o644 });
  }
  const codex = spawnTracedInstalledCodex(['app-server'], { home, codexHome, cwd: work, traceFile, pathBefore: (scenario.pathBefore ?? []).map((path) => join(home, path)) });
  const exited = new Promise<void>((resolve) => { codex.once('exit', () => resolve()); });
  const answers = new Map<number, (result: unknown) => void>();
  let turnEnded: (() => void) | undefined;
  createInterface({ input: codex.stdout }).on('line', (line) => {
    const message = JSON.parse(line) as { id?: number; method?: string; result?: unknown; error?: unknown };
    if (message.id !== undefined && message.method === undefined) answers.get(message.id)?.(message.result ?? message.error);
    if (message.method === 'turn/completed' || message.method === 'error') turnEnded?.();
  });
  let next = 1;
  const request = (method: string, params: object) => Promise.race([exited.then(() => undefined), new Promise<unknown>((resolve) => {
    const id = next++;
    answers.set(id, resolve);
    codex.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  })]);
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    await request('initialize', { clientInfo: { name: 'census', title: 'census', version: '0.0.0' }, capabilities: { experimentalApi: true } });
    codex.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
    await request('config/read', { includeLayers: false, cwd: work });
    const started = await request('thread/start', { cwd: work }) as { thread?: { id?: string } } | undefined;
    if (scenario.turn && started?.thread?.id) {
      const ended = new Promise<void>((resolve) => { turnEnded = resolve; });
      await request('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'Continue.' }], cwd: work });
      await Promise.race([ended, exited, wait(20_000)]);
    }
    // The MCP servers start beside the thread; the stdio one exits by itself.
    await Promise.race([exited, wait(6_000)]);
    codex.stdin.end();
    const timer = setTimeout(() => codex.kill('SIGKILL'), 20_000);
    await exited;
    clearTimeout(timer);
    const programs = codexTracePrograms(codexBinary);
    const roots = { base: scope.base, home, codexHome, work, codexPackage: dirname(dirname(codexBinary)), node: process.execPath };
    const trace = await readFile(traceFile, 'utf8');
    const missed = (scenario.runs ?? []).filter((path) => !trace.includes(`execve("${join(home, path)}"`));
    if (missed.length > 0) throw new Error(`The trace of "${scenario.name}" never ran ${missed.join(', ')}.`);
    return { ...parseCodexTrace(trace, programs), roots, connects: traceConnects(trace, [scope.base]) };
  } finally {
    codex.kill('SIGKILL');
    await scope.dispose();
  }
}
