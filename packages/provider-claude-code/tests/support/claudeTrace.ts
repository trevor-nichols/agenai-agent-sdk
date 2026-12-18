// ------------------------------------------------------------------------------------------------
//                claudeTrace.ts - Every file the installed Claude Code touches at run time (census trace)
// ------------------------------------------------------------------------------------------------
// The census sweep reads the binary's code (claudeSweep.ts); this checks it at run time: the installed
// Claude Code (the SDK's bundled build, fake values only, every endpoint a route could reach at a closed local port) runs
// under `strace -f` in a throwaway root, through its startup, an MCP server's and a plugin's loading,
// and a turn that fails at the model request. Every path it opens, stats or executes, those it finds
// missing included, is returned as written relative to the root's places (`~/` for the home, `<project>/`,
// `<root>/`, `<claude>` for the executable, `<sdk>/` for the SDK's package, `<node>/` for Node's), with
// process ids as `<pid>`, and with the program each traced process executed and the files it opened.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { confined } from './confinement.js';
import { CLAUDE_CODE_LOOPBACK_ENV } from './netGuard.js';
import { cleanUp, removeAfterClose, spawnOwned, type OwnedLaunch } from './ownedLaunch.js';

const require = createRequire(import.meta.url);
type Query = AsyncIterator<unknown> & { initializationResult(): Promise<unknown>; close(): void };

/** Whether this machine can trace: Linux with strace. */
export const claudeCodeTraceable = () => process.platform === 'linux' && spawnSync('strace', ['-V'], { stdio: 'ignore' }).status === 0;

// strace pads the PID column (inside a PID namespace a short PID is right-aligned).
export const CLAUDE_TRACE_SYSCALL = /^\s*(\d+)\s+(openat|open|stat|statx|newfstatat|lstat|execve)\((?:(?:AT_FDCWD|\d+),\s*)?"((?:[^"\\]|\\.)*)"/u;

/**
 * Reassemble interleaved calls at their original positions so a later exec cannot change the
 * attribution of an earlier open. An unfinished open still counts as an attempted path access.
 */
export function joinedTraceCalls(lines: readonly string[]): readonly string[] {
  const calls: string[] = [];
  const pending = new Map<string, { index: number; call: string }>();
  const unfinished = '<unfinished ...>';
  for (const line of lines) {
    const resume = /^\s*(\d+)\s+<\.\.\. (\w+) resumed>(.*)$/u.exec(line);
    if (resume) {
      const pid = resume[1]!;
      const start = pending.get(pid);
      if (!start || start.call !== resume[2]) throw new Error(`unmatched resumed ${resume[2]}`);
      pending.delete(pid);
      calls[start.index] = calls[start.index]!.slice(0, -unfinished.length).trimEnd() + resume[3]!;
      continue;
    }
    const start = /^\s*(\d+)\s+(\w+)\(/u.exec(line);
    if (!start) continue;
    const pid = start[1]!;
    if (pending.has(pid)) throw new Error(`overlapping ${start[2]} calls`);
    if (line.endsWith(unfinished)) pending.set(pid, { index: calls.length, call: start[2]! });
    calls.push(line);
  }
  for (const { call } of pending.values()) if (call === 'execve') throw new Error('incomplete execve trace');
  return calls;
}

/** A path as strace writes it (`\\ooo` octal bytes, `\\n`, `\\t`, `\\"`, `\\\\`), as the UTF-8 text it names. */
export function straceUnescaped(written: string): string {
  const bytes: number[] = [];
  for (let at = 0; at < written.length;) {
    const octal = /^\\([0-7]{1,3})/u.exec(written.slice(at));
    const escape = /^\\(.)/su.exec(written.slice(at));
    if (octal) { bytes.push(parseInt(octal[1]!, 8)); at += octal[0].length; }
    else if (escape) { bytes.push(...Buffer.from(({ n: '\n', t: '\t', r: '\r' } as Record<string, string>)[escape[1]!] ?? escape[1]!)); at += 2; }
    else { const character = String.fromCodePoint(written.codePointAt(at)!); bytes.push(...Buffer.from(character)); at += character.length; }
  }
  return Buffer.from(bytes).toString('utf8');
}

export interface ClaudeCodeTrace {
  /** Every path traced, as written relative to the run's places, including unsuccessful open and exec attempts. */
  readonly paths: Readonly<Record<string, readonly string[]>>;
  /** Each program a traced process executed, with the paths that process (and only it) opened. */
  readonly programs: Readonly<Record<string, readonly string[]>>;
}

/** A traced run with the terminal result frame its turn ended with. */
export interface ClaudeCodeTraceRun extends ClaudeCodeTrace {
  readonly result: Readonly<{ subtype: string; isError: boolean; costUsd: number }>;
}

/** The routes a trace runs: each with fake stores, every endpoint it could reach at a closed local port. */
export const CLAUDE_CODE_TRACE_ROUTES = ['api-key', 'federation', 'profile', 'bedrock', 'telemetry-grpc', 'aws-sso', 'aws-web-identity'] as const;
export type ClaudeCodeTraceRoute = typeof CLAUDE_CODE_TRACE_ROUTES[number];

const CLOSED = 'http://127.0.0.1:9';
const API_KEY = { ANTHROPIC_API_KEY: 'sk-ant-api03-FAKE-trace-key-00000' };
/** Bedrock with no instance metadata, and the AWS SDK's own clients (STS, the SSO portal and SSO OIDC) at the closed port. */
const AWS = { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1', AWS_EC2_METADATA_DISABLED: 'true', ANTHROPIC_BEDROCK_BASE_URL: CLOSED,
  AWS_ENDPOINT_URL: CLOSED, AWS_ENDPOINT_URL_STS: CLOSED, AWS_ENDPOINT_URL_SSO: CLOSED, AWS_ENDPOINT_URL_SSO_OIDC: CLOSED };
const PEM = (label: string, body: string) => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;

/** Each route's environment and the fake store files it reads, under the throwaway home. */
function routed(route: ClaudeCodeTraceRoute, home: string): Readonly<{ env: Record<string, string>; files: Record<string, unknown> }> {
  if (route === 'api-key') return { env: API_KEY, files: {} };
  if (route === 'telemetry-grpc') {
    // `https` keeps the gRPC exporters' TLS on, so they read the client key and certificate.
    return { env: { ...API_KEY, CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_METRICS_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://127.0.0.1:9', OTEL_METRIC_EXPORT_INTERVAL: '1000', OTEL_LOGS_EXPORT_INTERVAL: '1000',
      OTEL_EXPORTER_OTLP_CLIENT_KEY: join(home, 'otel', 'client.key'), OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE: join(home, 'otel', 'client.crt'),
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer test-value-0000-trace-otel-bearer' },
    files: { 'otel/client.key': PEM('PRIVATE KEY', 'FAKEtraceOtelClientKey0000000000000000000001'), 'otel/client.crt': PEM('CERTIFICATE', 'FAKEtraceOtelCertificate0001') } };
  }
  if (route === 'aws-sso') {
    // The SDK caches an SSO session's token under the SHA-1 of the session's name; one far from expiry is never refreshed.
    const cache = `.aws/sso/cache/${createHash('sha1').update('fake-trace').digest('hex')}.json`;
    return { env: { ...AWS, AWS_PROFILE: 'fake-sso' }, files: {
      '.aws/config': '[profile fake-sso]\nsso_session = fake-trace\nsso_account_id = 000000000000\nsso_role_name = FakeTraceRole\nregion = us-east-1\n\n'
        + '[sso-session fake-trace]\nsso_region = us-east-1\nsso_start_url = https://fake-trace.example.invalid/start\nsso_registration_scopes = sso:account:access\n',
      [cache]: { startUrl: 'https://fake-trace.example.invalid/start', region: 'us-east-1', accessToken: 'test-value-0000-trace-sso-access',
        expiresAt: '2099-01-01T00:00:00Z' } } };
  }
  if (route === 'aws-web-identity') {
    return { env: { ...AWS, AWS_WEB_IDENTITY_TOKEN_FILE: join(home, 'aws', 'web-identity.jwt'), AWS_ROLE_ARN: 'arn:aws:iam::000000000000:role/fake-trace',
      AWS_ROLE_SESSION_NAME: 'fake-trace' }, files: { 'aws/web-identity.jwt': 'eyJFAKEtraceWebIdentity.0000000001.sig\n' } };
  }
  if (route === 'federation') {
    return { env: { ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_FAKE000000000001', ANTHROPIC_ORGANIZATION_ID: '00000000-0000-4000-8000-000000000001',
      ANTHROPIC_IDENTITY_TOKEN_FILE: join(home, 'identity.jwt') }, files: { 'identity.jwt': 'eyJFAKEtraceIdentity.0000000001.sig\n' } };
  }
  if (route === 'profile') {
    return { env: {}, files: { '.config/anthropic/active_config': 'default\n',
      '.config/anthropic/configs/default.json': { authentication: { type: 'user_oauth', client_id: 'fake-trace-client-0001' } },
      '.config/anthropic/credentials/default.json': { access_token: 'test-value-0000-trace-profile-access', refresh_token: 'test-value-0000-trace-refresh' } } };
  }
  return { env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1', AWS_EC2_METADATA_DISABLED: 'true', ANTHROPIC_BEDROCK_BASE_URL: 'http://127.0.0.1:9' },
    files: { '.aws/credentials': '[default]\naws_access_key_id = AKIAFAKETRACE0000001\naws_secret_access_key = fake-trace-secret-000000000001\n' } };
}

/**
 * The trace of one run on `route`, its root outside any repository (a walk up from the project ends at the root of the file system)
 * and its strace output at `output` (deleted after).
 */
export async function traceClaudeCode(output: string, budgetMs = 90_000, route: ClaudeCodeTraceRoute = 'api-key'): Promise<ClaudeCodeTraceRun> {
  const sdk = require('@anthropic-ai/claude-agent-sdk') as { query(input: Record<string, unknown>): Query };
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-trace-')));
  const running: { launch?: OwnedLaunch; query?: Query } = {};
  const [home, project, plugin, trace] = [join(root, 'home'), join(root, 'project'), join(root, 'plugin'), output];
  let executable = '';
  try {
    // Claude's own temporary files and sockets stay in the root too: nothing a trace starts writes outside it.
    const temporary = join(root, 'tmp');
    for (const path of [join(home, '.claude'), project, join(plugin, '.claude-plugin'), join(plugin, 'hooks'), temporary]) await mkdir(path, { recursive: true });
    // Servers end with their stdin, as when Claude Code ends.
    const server = `require('fs').writeFileSync(process.argv[2], '1'); process.stdin.on('end', () => process.exit(0)).resume();\n`;
    await writeFile(join(root, 'server.cjs'), server);
    await writeFile(join(home, '.claude', '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true,
      mcpServers: { probe: { command: process.execPath, args: [join(root, 'server.cjs'), join(root, 'started')] } } }));
    await writeFile(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'traced', version: '0.0.1' }));
    await writeFile(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { tool: { command: process.execPath, args: [join(root, 'server.cjs'), join(root, 'plugin-started')] } } }));
    await writeFile(join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'true' }] }] } }));
    const stores = routed(route, home);
    for (const [path, content] of Object.entries(stores.files)) {
      await mkdir(dirname(join(home, path)), { recursive: true });
      await writeFile(join(home, path), typeof content === 'string' ? content : JSON.stringify(content));
    }
    const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TMPDIR: temporary, ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      ...CLAUDE_CODE_LOOPBACK_ENV, CLAUDE_CODE_MAX_RETRIES: '0', ...stores.env };
    const spawnClaudeCodeProcess = (spawned: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
      executable = spawned.command;
      const launch = spawnOwned('strace', ['-f', '-qq', '-o', trace, '-e', 'trace=openat,open,stat,statx,newfstatat,lstat,execve',
        ...confined(spawned.command, spawned.args, temporary, { cwd: spawned.cwd, env: spawned.env, workspace: root }).flat()],
        { cwd: spawned.cwd, env: spawned.env, signal: spawned.signal, stdio: ['pipe', 'pipe', 'ignore'] });
      launch.child.on('error', () => undefined);
      running.launch = launch;
      return launch.child;
    };
    let initialized!: () => void;
    const ready = new Promise<void>((resolve) => { initialized = resolve; });
    async function* prompt() {
      await ready;
      yield { type: 'user', message: { role: 'user', content: 'Hello.' }, parent_tool_use_id: null, session_id: '' };
      await new Promise(() => undefined);
    }
    const query = sdk.query({ prompt: prompt(), options: { cwd: project, env, settingSources: ['user', 'project', 'local'],
      plugins: [{ type: 'local', path: plugin }], spawnClaudeCodeProcess } });
    running.query = query;
    let ended: ClaudeCodeTraceRun['result'] | undefined;
    void (async () => {
      try {
        for await (const frame of query as unknown as AsyncIterable<{ type?: string; subtype?: string; is_error?: boolean; total_cost_usd?: number }>) {
          if (frame.type === 'result') ended ??= { subtype: String(frame.subtype), isError: frame.is_error === true, costUsd: Number(frame.total_cost_usd) };
        }
      } catch { /* closed */ }
    })();
    await query.initializationResult();
    initialized();
    const started = Date.now();
    while (!(ended && existsSync(join(root, 'started')) && existsSync(join(root, 'plugin-started')))) {
      if (Date.now() - started > budgetMs) throw new Error(`the traced run did not finish: turn ${ended ? 'ended' : 'open'}, servers ${existsSync(join(root, 'started'))}/${existsSync(join(root, 'plugin-started'))}`);
      await delay(50);
    }
    await delay(500);
    query.close();
    await delay(500);
    const sdkRoot = dirname(require.resolve('@anthropic-ai/claude-agent-sdk'));
    // The executable as the launch named it and as the operating system ran it (a launch link resolved): both are Claude Code.
    const real = await realpath(executable).catch(() => executable);
    const places: readonly (readonly [string, string])[] = [[executable, '<claude>'], ...(real === executable ? [] : [[real, '<claude>'] as const]), [home, '~'], [project, '<project>'], [plugin, '<plugin>'], [root, '<root>'],
      [dirname(executable), '<claude-directory>'], [sdkRoot, '<sdk>'], [dirname(process.execPath), '<node>'], [await realpath(tmpdir()), '<tmp>']];
    // Claude names a project's directories after its path.
    const slug = project.replace(/[^A-Za-z0-9]/gu, '-');
    // Each directory above the root but the file system's own, wherever the runner keeps its temporary files.
    const above = new Set<string>();
    for (let at = dirname(root); at !== dirname(at); at = dirname(at)) above.add(at);
    const relative = (path: string) => {
      if (above.has(path) && path !== places.at(-1)![0]) return '<above>';
      const place = places.find(([at]) => at && (path === at || path.startsWith(`${at}/`)));
      const higher = place ? undefined : [...above].find((at) => path.startsWith(`${at}/`));
      return (place ? `${place[1]}${path.slice(place[0].length)}` : higher ? `<above>${path.slice(higher.length)}` : path).split(slug).join('<project-slug>')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<uuid>').replace(/\d{4}-\d{2}-\d{2}T[\d-]+Z/gu, '<time>')
        .replace(/[0-9a-f]{12,}/gu, '<hex>').replace(/\.tmp\.[0-9a-f]+/gu, '.tmp.<hex>').replace(/\d{5,}/gu, '<n>')
        // Claude names its session files by its process id, which a fresh PID namespace keeps short.
        .replace(/(?<=\/sessions\/)\d+(?=\.)/gu, '<n>')
        .replace(/\/(claude|cc-socks)-\d+(?=\/|$)/gu, '/$1-<uid>').replace(/fswatch-probe-[A-Za-z0-9]+/gu, 'fswatch-probe-<id>')
        .replace(/\/(?:\d+)(?=\/|$)/gu, '/<pid>');
    };
    const access = parseClaudeTrace((await readFile(trace, 'utf8')).split('\n'), relative);
    return { ...access, result: ended! };
  } finally {
    await cleanUp(
      () => running.query?.close(),
      () => running.launch?.kill('SIGKILL'),
      () => running.launch?.ended(),
      () => removeAfterClose([running.launch], root, trace),
    );
  }
}

/** The path census includes attempts. Only successful opens belong to the executing program. */
export function parseClaudeTrace(lines: readonly string[], relative: (path: string) => string): ClaudeCodeTrace {
  const paths = new Map<string, Set<string>>();
  const programOf = new Map<string, string>();
  const programs = new Map<string, Set<string>>();
  // The trace starts where Claude Code does: what the sandbox that launches it does first is not Claude's.
  let claudeBegan = false;
  let read = 0;
  for (const line of joinedTraceCalls(lines)) {
    const match = CLAUDE_TRACE_SYSCALL.exec(line);
    if (!match) continue;
    read += 1;
    const pid = match[1]!;
    const call = match[2]!;
    const path = relative(straceUnescaped(match[3]!));
    // This trace uses plain strace without descriptor annotations. Only a nonnegative
    // descriptor proves an open. An errno, restart marker or unfinished call never does.
    const result = /\)\s+=\s+(\d+)\s*$/u.exec(line)?.[1];
    const kind = call === 'execve' ? (result === '0' ? 'exec' : 'exec-attempt')
      : call === 'open' || call === 'openat' ? (result === undefined ? 'open-attempt' : 'open') : 'stat';
    if (kind === 'exec') programOf.set(pid, path);
    claudeBegan ||= programOf.get(pid) === '<claude>';
    if (!claudeBegan) continue;
    paths.set(path, (paths.get(path) ?? new Set()).add(kind));
    const program = programOf.get(pid) ?? '<claude>';
    if (kind === 'open') programs.set(program, (programs.get(program) ?? new Set()).add(path));
  }
  // A parse that reads nothing fails rather than passing empty.
  if (read === 0) throw new Error(`the trace parse read no call from its ${lines.length} lines`);
  if (!claudeBegan || paths.size === 0) throw new Error(`the trace never saw Claude Code start (${read} calls read)`);
  const sorted = (map: Map<string, Set<string>>) => Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)).map(([key, set]) => [key, [...set].sort()]));
  return { paths: sorted(paths), programs: sorted(programs) };
}
