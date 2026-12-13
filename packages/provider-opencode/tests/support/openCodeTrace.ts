// ------------------------------------------------------------------------------------------------
//                openCodeTrace.ts - Every file the installed OpenCode names, under strace and offline: startup, a session, an npm plugin, a Vertex route (item 6)
// ------------------------------------------------------------------------------------------------

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { assertOpenCodeGuarded } from './openCodeGuard.js';
import { OPENCODE_TRACE_VERTEX, openCodeTraceCloudPlaces, planOpenCodeTraceCloud, serveOpenCodeTraceCloud } from './openCodeTraceCloud.js';

/** The calls traced: `open`, `openat`, `stat` and `execve`, and the stat, access and readlink calls Bun and glibc make in their place. */
export const OPENCODE_TRACE_CALLS = Object.freeze(['open', 'openat', 'stat', 'execve', 'newfstatat', 'statx', 'lstat', 'access', 'faccessat',
  'faccessat2', 'readlink', 'readlinkat']);
/**
 * What a run reached: OpenCode listening, a session made, its tools run, the model's reply, the npm plugin installed and
 * loaded, and a Vertex session's token derived through the nested Google source (the exchange and the impersonation).
 */
export type OpenCodeTraceReached = Readonly<Record<'listening' | 'session' | 'tools' | 'reply' | 'plugin' | 'cloud', boolean>>;
/** Each file or directory a traced process named, with the run's places as `$HOME`, `$PROJECT`…, found or absent. */
export type OpenCodeTrace = Readonly<{ files: Readonly<Record<string, 'found' | 'absent'>>; reached: OpenCodeTraceReached }>;

const PLUGIN = '@agen-fake/opencode-trace-plugin';
const TARBALL = 'opencode-trace-plugin-1.0.0.tgz';
const FAKE = Object.freeze({ password: 'trace-fake-password-0000', apiKey: 'trace-fake-api-key-0000', npmToken: 'trace-fake-npm-token-0000' });
// strace pads the PID column inside a PID namespace, and prints `[pid N]` in some modes (review 38 B).
const CALL = new RegExp(String.raw`^\s*(?:\[pid\s+)?(\d+)\]?\s+(${OPENCODE_TRACE_CALLS.join('|')})\((?:(AT_FDCWD|-?\d+)(?:<([^>]*)>)?,\s*)?"((?:[^"\\]|\\.)*)"(.*)$`, 'u');

/** A run's places, longest first, each normalized to its name; the project's ancestors as `$ANCESTOR`. */
export function openCodeTracePlaces(root: string, binary: string): readonly (readonly [string, string])[] {
  const places: [string, string][] = [['$PROJECT', join(root, 'project')], ['$HOME', join(root, 'home')], ['$TMPDIR', join(root, 'tmp')],
    ...(['CONFIG', 'DATA', 'STATE', 'CACHE'] as const).map((kind): [string, string] => [`$XDG_${kind}_HOME`, join(root, `xdg-${kind.toLowerCase()}`)]),
    ['$OPENCODE', binary], ['$OPENCODE_DIR', dirname(binary)], ['$OPENCODE_PREFIX', dirname(dirname(binary))], ...openCodeTraceCloudPlaces(root)];
  for (let ancestor = root; ancestor !== dirname(ancestor); ancestor = dirname(ancestor)) places.push(['$ANCESTOR', ancestor]);
  return places.sort(([, a], [, b]) => b.length - a.length);
}

/** A traced path with its run's places named and what differs per run (pids, ids, hashes, generations) as `*`. */
export function normalizeOpenCodePath(path: string, places: readonly (readonly [string, string])[]): string {
  const named = places.reduce((current, [name, place]) => (current === place || current.startsWith(`${place}/`) ? `${name}${current.slice(place.length)}` : current), path)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, '*')
    .replace(/\/_cacache\/(content-v2\/[^/]+|index-v5)\/[0-9a-f]{2}\/[0-9a-f]{2}(?=\/|$)/gu, '/_cacache/$1/*/*');
  return named.split('/').map((segment) => segment.startsWith('$') ? segment : segment
    .replace(/(?=[A-Za-z_-]*\d)(?=\d*[A-Za-z])[0-9A-Za-z]{12,}|[0-9a-f]{8,}|\d{3,}/gu, '*')).join('/').replace(/\/fd\/\d+$/u, '/fd/*');
}

/**
 * Every path the trace's calls name into `files`, resolved against the directory `-y` decodes (`$CWD` when a call has
 * none), found when any call on it succeeded; a call strace splits finds its result on its `resumed` line.
 */
/** How many calls each parse's result was read from, over every trace parsed into it. */
const parsedCalls = new WeakMap<object, number>();

/**
 * `files`, once the parse read a call: a trace the parse read no call of says nothing (its lines are not in the format
 * parsed), so a test fails rather than passing empty (review 38 B).
 */
export function openCodeTraceRead<T extends object>(files: T): T {
  if (!parsedCalls.get(files)) throw new Error('The OpenCode trace parse read no call: its lines are not in the format it parses.');
  return files;
}

export function parseOpenCodeTrace(text: string, places: readonly (readonly [string, string])[], files: Record<string, 'found' | 'absent'> = {}) {
  const note = (path: string, result: string) => {
    files[path] = files[path] === 'found' || !/=\s+-1\s+E[A-Z]+/u.test(result) ? 'found' : 'absent';
  };
  const pending = new Map<string, string>();
  let calls = 0;
  for (const line of text.split('\n')) {
    const resumed = /^\s*(?:\[pid\s+)?(\d+)\]?\s+<\.\.\. \w+ resumed>(.*)$/u.exec(line);
    if (resumed) {
      if (pending.has(resumed[1]!)) note(pending.get(resumed[1]!)!, resumed[2]!);
      pending.delete(resumed[1]!);
      continue;
    }
    const match = CALL.exec(line);
    if (match) calls += 1;
    if (!match || match[5] === '') continue;
    const raw = match[5]!.replace(/\\x([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\\(.)/gu, '$1');
    const absolute = raw.startsWith('/') ? raw : match[4] ? resolve(match[4], raw) : `$CWD/${raw}`;
    const path = normalizeOpenCodePath(absolute, places);
    files[path] ??= 'absent';
    if (/<unfinished \.\.\.>\s*$/u.test(match[6]!)) pending.set(match[1]!, path);
    else note(path, match[6]!);
  }
  parsedCalls.set(files, (parsedCalls.get(files) ?? 0) + calls);
  return files;
}

/** The plugin's package, built per run: loading it writes the marker, the proof OpenCode loaded what npm installed. */
function pluginPackage(root: string, marker: string) {
  const folder = join(root, 'plugin', 'package');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: PLUGIN, version: '1.0.0', type: 'module', main: 'index.js' }));
  writeFileSync(join(folder, 'index.js'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'loaded');\n`
    + `export default { id: 'agen-fake-trace', setup: async () => ({}) };\n`);
  const tarball = join(root, 'plugin', TARBALL);
  const packed = spawnSync('tar', ['-czf', tarball, '-C', dirname(folder), 'package']);
  if (packed.status !== 0) throw new Error(`tar failed: ${packed.stderr.toString()}`);
  const bytes = readFileSync(tarball);
  return { bytes, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, shasum: createHash('sha1').update(bytes).digest('hex') };
}

type Tool = { function?: { name?: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } } };

/** The model's first answer in a turn with tools: OpenCode's own `read` of a project file and `shell`, each argument by its name. */
function toolCalls(tools: readonly Tool[], file: string) {
  const argument = (name: string) => (/path/iu.test(name) ? file : /command/iu.test(name) ? 'ls' : /description/iu.test(name) ? 'List the project' : undefined);
  return tools.filter((tool) => ['read', 'shell'].includes(tool.function?.name ?? '')).map((tool, index) => ({ index, id: `call_${index}`, type: 'function',
    function: { name: tool.function!.name, arguments: JSON.stringify(Object.fromEntries((tool.function!.parameters?.required ?? [])
      .flatMap((name) => (argument(name) === undefined ? [] : [[name, argument(name)]])))) } }));
}

/**
 * A loopback model that has OpenCode run its `read` and `shell` tools once in a turn that offers them and otherwise answers
 * with one word, and a loopback registry that serves only the plugin.
 */
async function fakeServices(plugin: ReturnType<typeof pluginPackage>, file: string) {
  const served = { completions: 0, toolResults: 0, tarballs: 0, tools: [] as string[], other: [] as string[], cloud: { sts: 0, impersonations: 0, vertex: 0 } };
  const json = (response: ServerResponse, value: unknown, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const path = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname);
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      if (request.method === 'POST' && path.endsWith('/chat/completions')) {
        served.completions += 1;
        const request = JSON.parse(body || '{}') as { stream?: boolean; tools?: Tool[]; messages?: { role?: string }[] };
        const answered = request.messages?.some((message) => message.role === 'tool') === true;
        if (answered) served.toolResults += 1;
        const calls = answered ? [] : toolCalls(request.tools ?? [], file);
        served.tools.push(...(request.tools ?? []).map((tool) => `${tool.function?.name}(${(tool.function?.parameters?.required ?? []).join(',')})`)
          .filter((tool) => !served.tools.includes(tool)));
        const base = { id: 'trace', created: 0, model: 'fake' };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const [delta, finish] = calls.length ? [{ role: 'assistant', tool_calls: calls }, 'tool_calls'] : [{ role: 'assistant', content: 'Traced.' }, 'stop'];
        if (request.stream !== true) {
          return json(response, { ...base, object: 'chat.completion', choices: [{ index: 0, message: delta, finish_reason: finish }], usage });
        }
        const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(event({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] }));
        response.write(event({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finish }], usage }));
        return response.end('data: [DONE]\n\n');
      }
      if (path === `/${PLUGIN}`) {
        return json(response, { name: PLUGIN, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name: PLUGIN, version: '1.0.0', main: 'index.js', type: 'module',
          dist: { tarball: `${origin}/${PLUGIN}/-/${TARBALL}`, integrity: plugin.integrity, shasum: plugin.shasum } } } });
      }
      if (path === `/${PLUGIN}/-/${TARBALL}`) {
        served.tarballs += 1;
        response.writeHead(200, { 'content-type': 'application/octet-stream' });
        return response.end(plugin.bytes);
      }
      if (serveOpenCodeTraceCloud(request.method ?? '', path, response, served.cloud)) return undefined;
      served.other.push(`${request.method} ${path}`);
      return json(response, { error: 'not_found' }, 404);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { port: (server.address() as AddressInfo).port, served, close: () => new Promise<void>((done) => server.close(() => done())) };
}

const until = async (check: () => Promise<boolean> | boolean, ms: number) => {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise((done) => setTimeout(done, 250))) if (await check()) return true;
  return false;
};

/** Runs `command` under strace into `file`, the run's own environment only, from the project. */
function traced(strace: string, file: string, command: readonly string[], env: NodeJS.ProcessEnv, cwd: string) {
  return spawn(strace, ['-f', '-qq', '-y', '-s', '512', '-e', 'signal=none', '-e', `trace=${OPENCODE_TRACE_CALLS.join(',')}`, '-o', file, ...command],
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * OpenCode's version probe, then `opencode serve` (the adapter's own arguments) through startup, a session whose prompt
 * the loopback model answers, the npm plugin its configuration names installed from the loopback registry and loaded,
 * and a Vertex session whose token Google's library derives from an impersonated account over a nested external source
 * (`openCodeTraceCloud.ts`), every endpoint loopback; every file each names, normalized. Refuses unless the only network
 * is loopback (run it in `bwrap --unshare-net`).
 */
export async function traceOpenCode(input: Readonly<{ binary: string; root: string; strace?: string }>): Promise<OpenCodeTrace & { log: string }> {
  const interfaces = Object.keys(networkInterfaces());
  if (interfaces.some((name) => name !== 'lo')) throw new Error(`refusing to trace with a network beyond loopback: ${interfaces.join(', ')}`);
  const strace = input.strace ?? 'strace';
  const places = openCodeTracePlaces(input.root, input.binary);
  const place = (name: string) => places.find(([key]) => key === name)![1];
  for (const name of ['$PROJECT', '$HOME', '$TMPDIR', '$XDG_CONFIG_HOME', '$XDG_DATA_HOME', '$XDG_STATE_HOME', '$XDG_CACHE_HOME']) mkdirSync(place(name), { recursive: true });
  const marker = join(place('$TMPDIR'), 'agen-fake-plugin-loaded');
  const fake = await fakeServices(pluginPackage(input.root, marker), join(place('$PROJECT'), 'README.md'));
  const origin = `http://127.0.0.1:${fake.port}`;
  writeFileSync(join(place('$HOME'), '.npmrc'), `registry=${origin}/\n//127.0.0.1:${fake.port}/:_authToken=${FAKE.npmToken}\n`);
  const cloud = planOpenCodeTraceCloud(input.root, origin);
  mkdirSync(join(place('$XDG_CONFIG_HOME'), 'opencode'), { recursive: true });
  writeFileSync(join(place('$XDG_CONFIG_HOME'), 'opencode', 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json',
    model: 'trace/fake', small_model: 'trace/fake', plugin: [`${PLUGIN}@1.0.0`], permission: { read: 'allow', shell: 'allow' },
    provider: { trace: { npm: '@ai-sdk/openai-compatible', name: 'Trace', options: { baseURL: `${origin}/v1`, apiKey: FAKE.apiKey }, models: { fake: { name: 'Fake' } } },
      ...cloud.provider } }));
  writeFileSync(join(place('$PROJECT'), 'README.md'), '# Trace\n');
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: place('$HOME'), TMPDIR: place('$TMPDIR'), OPENCODE_SERVER_PASSWORD: FAKE.password,
    XDG_CONFIG_HOME: place('$XDG_CONFIG_HOME'), XDG_DATA_HOME: place('$XDG_DATA_HOME'), XDG_STATE_HOME: place('$XDG_STATE_HOME'), XDG_CACHE_HOME: place('$XDG_CACHE_HOME'),
    ...cloud.env };
  const files = [join(input.root, 'strace-version.txt'), join(input.root, 'strace-serve.txt')];
  const reached = { listening: false, session: false, tools: false, reply: false, plugin: false, cloud: false };
  let log = '';
  try {
    const probe = traced(strace, files[0]!, [input.binary, '--version'], env, place('$PROJECT'));
    await new Promise((done) => probe.on('close', done));
    const serve = traced(strace, files[1]!, [input.binary, 'serve', '--hostname', '127.0.0.1', '--port', '0'], env, place('$PROJECT'));
    const closed = new Promise((done) => serve.on('close', done));
    let server: string | undefined;
    const read = (chunk: Buffer) => {
      log += chunk.toString('utf8');
      server ??= /server listening on (http:\/\/127\.0\.0\.1:\d{1,5})/u.exec(log)?.[1];
    };
    serve.stdout.on('data', read);
    serve.stderr.on('data', read);
    try {
      reached.listening = await until(() => server !== undefined, 60_000);
      const call = async (method: string, path: string, body?: unknown) => {
        const response = await fetch(`${server}${path}`, { method, headers: { authorization: `Basic ${Buffer.from(`opencode:${FAKE.password}`).toString('base64')}`,
          'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        const text = await response.text();
        log += `\n${method} ${path} ${response.status} ${text.slice(0, 400)}`;
        return { status: response.status, text };
      };
      const session = async () => {
        const created = await call('POST', '/api/session', { location: { directory: place('$PROJECT') } });
        const id = /"id"\s*:\s*"([^"]+)"/u.exec(created.text)?.[1];
        return created.status < 300 && id !== undefined ? encodeURIComponent(id) : undefined;
      };
      if (reached.listening) {
        const id = await session();
        reached.session = id !== undefined;
        if (id) {
          await call('POST', `/api/session/${id}/prompt`, { text: 'Reply with one word.' });
          reached.reply = await until(async () => fake.served.completions > 0 && (await call('GET', `/api/session/${id}/message`)).text.includes('Traced.'), 90_000);
          reached.tools = fake.served.toolResults > 0;
          await call('GET', '/api/provider');
        }
        reached.plugin = await until(() => existsSync(marker), 60_000);
        // A second session on the Vertex model: Google's library reads the credential file and its nested source for the token.
        const vertex = await session();
        if (vertex) {
          await call('POST', `/api/session/${vertex}/model`, { model: { providerID: OPENCODE_TRACE_VERTEX.provider, id: OPENCODE_TRACE_VERTEX.model } });
          await call('POST', `/api/session/${vertex}/prompt`, { text: 'Reply with one word.' });
          reached.cloud = await until(() => fake.served.cloud.sts > 0 && fake.served.cloud.impersonations > 0, 60_000);
        }
      }
    } finally {
      const children = existsSync(`/proc/${serve.pid}/task/${serve.pid}/children`)
        ? readFileSync(`/proc/${serve.pid}/task/${serve.pid}/children`, 'utf8').trim().split(/\s+/u).filter(Boolean) : [];
      for (const pid of children) process.kill(Number(pid), 'SIGTERM');
      if (!(await Promise.race([closed.then(() => true), new Promise((done) => setTimeout(() => done(false), 20_000))]))) serve.kill('SIGKILL');
      await closed;
    }
    const traces: Record<string, 'found' | 'absent'> = {};
    for (const file of files) parseOpenCodeTrace(readFileSync(file, 'utf8'), places, traces);
    openCodeTraceRead(traces);
    log += `\nserved ${JSON.stringify(fake.served)}`;
    return { files: Object.fromEntries(Object.entries(traces).sort(([a], [b]) => a.localeCompare(b))), reached, log };
  } finally {
    await fake.close();
    for (const file of files) rmSync(file, { force: true });
  }
}

/** The Linux OpenCode a trace runs, named by `AGEN_AI_OPENCODE_TRACE_BINARY`; only a process under the home guard is handed it. */
export function openCodeTraceBinary(): string | undefined {
  const path = process.env.AGEN_AI_OPENCODE_TRACE_BINARY;
  if (path !== undefined) assertOpenCodeGuarded('A trace of the installed OpenCode (AGEN_AI_OPENCODE_TRACE_BINARY)');
  return path;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assertOpenCodeGuarded('The trace');
  const [binary, root, out] = process.argv.slice(2);
  const trace = await traceOpenCode({ binary: binary!, root: root! });
  writeFileSync(out!, `${JSON.stringify(trace, null, 1)}\n`);
}
