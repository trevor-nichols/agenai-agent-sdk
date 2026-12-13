// ------------------------------------------------------------------------------------------------
//                scriptedExecutable.ts - A scripted `claude` replaying recorded CLI frames (E2)
// ------------------------------------------------------------------------------------------------
// Passed as pathToClaudeCodeExecutable under the real Claude Agent SDK. In `frames` mode it replays a
// recorded stream-json session in strict order: recorded stdin frames wait for the SDK's own frame
// (whose control request ids and prompt uuids replace the recorded ones), recorded stdout frames are
// written back. In `peer` mode it acts as Claude Code's side of the stream: steps write stdout frames
// exactly as given, wait for the SDK's prompts, control requests and replies, and the SDK's control
// requests are answered from recorded response frames. The recorded session id becomes the one the SDK
// passed (`--session-id`, else `--resume`) and `/workspace/project` the working directory. It logs argv
// and environment variable names (never values), and in peer mode every line in both directions with
// the pid of the launch that carried it.

import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type ScriptedClaudeCodePeerStep =
  /** One stdout line: the frame as given, with recorded ids replaced by live ones. */
  | Readonly<{ write: unknown }>
  /** Wait for the SDK's next user frame; its uuid replaces the recorded prompt uuid. */
  | Readonly<{ awaitUser: string | null }>
  /** Wait until the SDK has sent a control request of this subtype (one per step, in order). */
  | Readonly<{ awaitControl: string }>
  /** Answer the oldest unanswered SDK control request of this subtype from `responses`. */
  | Readonly<{ respond: string }>
  /** Wait for the SDK's control_response to the reverse request with this (recorded) id. */
  | Readonly<{ awaitReply: string }>
  /** Wait this many milliseconds (Claude busy, or a reply that comes late). */
  | Readonly<{ pause: number }>
  /** Wait until this path exists: the test, having observed what it waits for, lets Claude go on. */
  | Readonly<{ awaitPath: string }>
  /** Write this frame over and over for this many milliseconds, so frames keep arriving on every turn of the reader's event loop. */
  | Readonly<{ stream: unknown; ms: number }>
  /** One write of this text to stderr, as given. */
  | Readonly<{ stderr: string }>
  | Readonly<{ kill: 'SIGKILL' }>
  | Readonly<{ exit: number }>;

export interface ScriptedClaudeCodePeer {
  readonly steps: readonly ScriptedClaudeCodePeerStep[];
  /**
   * Whole control_response frames per request subtype, used in order (the last repeats). Their
   * `response.request_id` is replaced by the live request's id. A subtype that a `respond` step names
   * is answered there; any other request is answered on arrival, by default with `{}`. As Claude Code
   * 2.1.328 does, a successful `initialize` answer to a request carrying external `mcpServers` also
   * says `mcp_servers_applied: true`.
   */
  readonly responses: Readonly<Record<string, readonly unknown[]>>;
  /**
   * As Claude Code 2.1.328 does, a successful `set_permission_mode` that changes the mode is followed by a `system/status` frame naming
   * the mode applied (`manual` is `default`). By default on, unless the script writes mode reports of its own (an overtaken or withheld one).
   */
  readonly reportsModes?: boolean;
  /**
   * As Claude Code 2.1.328 does, a permission reply whose `setMode` update changes the mode is followed by a `system/status` frame naming
   * it. By default on, unless the script comes from a recording whose own replies made such updates (its steps carry their reports).
   */
  readonly reportsReplyModes?: boolean;
  /**
   * As Claude Code does when its input closes or it receives SIGTERM, stop gracefully: take this many milliseconds to stop the work it
   * started, then exit. The traffic log records `{ term: 'input closed' }` or `{ term: 'received' }`, then `{ term: 'stopped' }`.
   */
  readonly termGrace?: number;
  /**
   * With `termGrace`: as Claude Code finishes what it read before stopping, answer every control request it still holds a little into
   * its grace, recording `{ term: 'answering' }` before and `{ term: 'answered' }` after.
   */
  readonly answersOnStop?: boolean;
}

export interface ScriptedClaudeCodeExecutableBehavior {
  /** Recorded frames, as in fixtures/<release>/cli/<scenario>.json (frames mode). */
  readonly frames?: readonly Readonly<{ direction: 'stdin' | 'stdout'; frame: unknown }>[];
  /** Claude Code's side of a session (peer mode); takes precedence over `frames`. */
  readonly peer?: ScriptedClaudeCodePeer;
  /** Exit with this code before reading anything (a startup refusal). */
  readonly exitAtStartup?: number;
  /** Bytes written to stderr at startup. */
  readonly stderrBytes?: number;
  /** Kill itself with SIGKILL after writing the stdout frame whose index this is (frames mode). */
  readonly killAfterFrame?: number;
  /** Probe answers instead of the built-in ones. */
  readonly probes?: Readonly<{ version?: string; help?: string; authHelp?: string; authStatus?: Readonly<{ stdout: string; exitCode: number }> }>;
}

const SCRIPT = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const behavior = JSON.parse(fs.readFileSync(process.env.SCRIPTED_CLAUDE_BEHAVIOR, 'utf8'));
const probes = behavior.probes || {};
const args = process.argv.slice(2);
const print = (text, code) => { process.stdout.write(text, () => process.exit(code)); };
if (args[0] === '--version') print(probes.version ?? '2.1.328 (Claude Code)\n', 0);
else if (args[0] === '--help') print(probes.help ?? '  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")\n', 0);
else if (args[0] === 'auth' && args[1] === 'help') print(probes.authHelp ?? '  --claudeai       Use Claude subscription (default)\n  --console\n', 0);
else if (args[0] === 'auth') {
  const status = probes.authStatus ?? { exitCode: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' }) + '\n' };
  print(status.stdout, status.exitCode);
} else session();

function session() {
  const names = Object.keys(process.env).filter((name) => !name.startsWith('SCRIPTED_CLAUDE_')).sort();
  fs.appendFileSync(process.env.SCRIPTED_CLAUDE_LOG, JSON.stringify({ argv: args, envNames: names }) + '\n');
  if (behavior.stderrBytes) process.stderr.write('x'.repeat(behavior.stderrBytes));
  if (behavior.exitAtStartup !== undefined) process.exit(behavior.exitAtStartup);
  const traffic = (entry) => fs.appendFileSync(process.env.SCRIPTED_CLAUDE_TRAFFIC, JSON.stringify({ pid: process.pid, ...entry }) + '\n');
  const ids = new Map();
  const flag = (name) => { const at = args.findIndex((arg) => arg === name || arg.startsWith(name + '=')); return at < 0 ? undefined : args[at].includes('=') ? args[at].slice(name.length + 1) : args[at + 1]; };
  const live = flag('--session-id') ?? flag('--resume');
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const rewrite = (value, key) => {
    if (typeof value === 'string') {
      if (key === 'session_id' && live && UUID.test(value) && !ids.has(value)) ids.set(value, live);
      const mapped = ids.get(value) ?? value;
      return mapped.includes('/workspace/project') ? mapped.split('/workspace/project').join(process.cwd()) : mapped;
    }
    if (Array.isArray(value)) return value.map((entry) => rewrite(entry));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, rewrite(entry, name)]));
    return value;
  };
  const write = (frame, source) => {
    const line = JSON.stringify(rewrite(frame));
    if (behavior.peer) traffic({ out: source, recorded: JSON.stringify(frame), line });
    process.stdout.write(line + '\n');
  };
  const lines = [];
  let waiting;
  // Like Claude Code, its configuration reads are answered as they arrive (unless the recording answers them itself).
  const REPORTS = { get_settings: { effective: {}, sources: [] }, mcp_status: { mcpServers: [] } };
  const recordedReads = new Set((behavior.frames || []).flatMap((entry) => (entry.direction === 'stdin' && entry.frame && entry.frame.type === 'control_request'
    ? [entry.frame.request && entry.frame.request.subtype] : [])));
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    if (behavior.peer) traffic({ in: line });
    if (!behavior.peer) {
      let frame;
      try { frame = JSON.parse(line); } catch { frame = undefined; }
      const subtype = frame && frame.type === 'control_request' && frame.request && frame.request.subtype;
      if (subtype && Object.hasOwn(REPORTS, subtype) && !recordedReads.has(subtype)) {
        write({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: REPORTS[subtype] } }, 'response');
        return;
      }
    }
    if (waiting) { const resolve = waiting; waiting = undefined; resolve(line); } else lines.push(line);
  });
  process.stdin.on('end', () => { if (waiting) waiting(undefined); else lines.push(undefined); });
  const nextLine = () => lines.length ? Promise.resolve(lines.shift()) : new Promise((resolve) => { waiting = resolve; });
  const end = (code) => process.stdout.write('', () => process.exit(code));
  const kill = () => new Promise((resolve) => process.stdout.write('', resolve)).then(() => process.kill(process.pid, 'SIGKILL'));
  if (behavior.peer) return peer(behavior.peer, write, nextLine, end, kill, ids, traffic);
  const learn = (recorded, current) => {
    if (!recorded || !current || typeof recorded !== 'object') return;
    if (recorded.request_id && current.request_id) ids.set(recorded.request_id, current.request_id);
    if (recorded.uuid && current.uuid) ids.set(recorded.uuid, current.uuid);
    if (recorded.request && current.request) learn(recorded.request, current.request);
  };
  (async () => {
    for (const [index, entry] of behavior.frames.entries()) {
      if (entry.direction === 'stdin') {
        const line = await nextLine();
        if (line === undefined) process.exit(0);
        try { learn(entry.frame, JSON.parse(line)); } catch {}
        continue;
      }
      write(entry.frame, index);
      if (behavior.killAfterFrame === index) await kill();
    }
    // Past the recording, Claude Code still answers the SDK's control requests (a context usage read, for example).
    for (let line = await nextLine(); line !== undefined; line = await nextLine()) {
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type === 'control_request') write({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } }, 'response');
    }
    end(0);
  })();
}

function peer(script, write, nextLine, end, kill, ids, traffic) {
  let terminating = false;
  const shutdown = (cause) => {
    if (terminating) return;
    terminating = true;
    traffic({ term: cause });
    if (script.answersOnStop) {
      setTimeout(() => {
        traffic({ term: 'answering' });
        for (const frames of unanswered.values()) for (const frame of frames.splice(0)) answer(frame);
        traffic({ term: 'answered' });
      }, Math.min(200, script.termGrace / 2));
    }
    setTimeout(() => { traffic({ term: 'stopped' }); process.exit(0); }, script.termGrace);
  };
  if (script.termGrace) process.on('SIGTERM', () => shutdown('received'));
  const DEFAULTS = { interrupt: { still_queued: [] }, cancel_async_message: { cancelled: true }, mcp_status: { mcpServers: [] }, get_settings: { effective: {}, sources: [] } };
  const scripted = new Map();
  for (const step of script.steps) if (step.respond) scripted.set(step.respond, (scripted.get(step.respond) || 0) + 1);
  const used = new Map();
  const unanswered = new Map();
  const arrived = new Map();
  const replies = new Set();
  let wake;
  let mode;
  let reports = 0;
  const reportsModes = script.reportsModes ?? !script.steps.some((step) => step.write && step.write.type === 'system' && step.write.subtype === 'status'
    && step.write.permissionMode !== undefined);
  // The initialize acknowledgement (see responses) goes on a copy: a later request reuses the recorded frame as recorded.
  const acknowledged = (request, frame) => {
    const servers = request.request && request.request.subtype === 'initialize' && request.request.mcpServers;
    const reply = frame && frame.response;
    if (!servers || Object.keys(servers).length === 0 || !reply || reply.subtype !== 'success') return frame;
    return { ...frame, response: { ...reply, response: { ...reply.response, mcp_servers_applied: true } } };
  };
  const answer = (request) => {
    const subtype = request.request && request.request.subtype;
    const frames = script.responses[subtype] || [];
    const call = used.get(subtype) || 0;
    used.set(subtype, call + 1);
    const frame = acknowledged(request, frames.length ? frames[Math.min(call, frames.length - 1)]
      : { type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: DEFAULTS[subtype] ?? {} } });
    const recorded = frame && frame.response && frame.response.request_id;
    if (typeof recorded === 'string') ids.set(recorded, request.request_id);
    write(frame, 'response:' + subtype + ':' + call);
    const reply = frame && frame.response;
    if (subtype === 'initialize' && reply && reply.response) mode = reply.response.current_permission_mode;
    if (subtype === 'set_permission_mode' && reportsModes && reply && reply.subtype === 'success') report(request.request.mode);
  };
  // Claude reports every change of its mode, whatever made it: a mode write, or a permission reply's setMode update.
  const report = (requested) => {
    const applied = requested === 'manual' ? 'default' : requested;
    if (applied === mode) return;
    mode = applied;
    reports += 1;
    write({ type: 'system', subtype: 'status', status: null, permissionMode: applied, session_id: '00000000-0000-4000-8000-00000000a000',
      uuid: '00000000-0000-4000-8000-' + String(30000 + reports).padStart(12, '0') }, 'status:' + reports);
  };
  const replied = (response) => {
    const updates = response && response.response && Array.isArray(response.response.updatedPermissions) ? response.response.updatedPermissions : [];
    const set = updates.filter((update) => update && update.type === 'setMode' && typeof update.mode === 'string').at(-1);
    if (set && script.reportsReplyModes !== false) report(set.mode);
  };
  const pump = async () => {
    for (;;) {
      const line = await nextLine();
      if (line === undefined) return script.termGrace ? shutdown('input closed') : end(0);
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type === 'control_request') {
        const subtype = frame.request && frame.request.subtype;
        const count = (arrived.get(subtype) || 0) + 1;
        arrived.set(subtype, count);
        if (count <= (scripted.get(subtype) || 0)) unanswered.set(subtype, [...(unanswered.get(subtype) || []), frame]);
        else answer(frame);
      } else if (frame.type === 'control_response' && frame.response) {
        replies.add(frame.response.request_id);
        replied(frame.response);
      }
      else if (frame.type === 'user') arrived.set('$user', [...(arrived.get('$user') || []), frame]);
      const resolve = wake; wake = undefined; resolve && resolve();
    }
  };
  const until = (ready) => ready() ? Promise.resolve() : new Promise((resolve) => {
    const check = () => { if (ready()) resolve(); else wake = check; };
    wake = check;
  });
  void pump();
  (async () => {
    const awaited = new Map();
    for (const [index, step] of script.steps.entries()) {
      if ('write' in step) {
        if (step.write && step.write.type === 'system' && typeof step.write.permissionMode === 'string') mode = step.write.permissionMode;
        write(step.write, index);
      }
      else if ('awaitUser' in step) {
        await until(() => (arrived.get('$user') || []).length > 0);
        const prompt = arrived.get('$user').shift();
        if (step.awaitUser && typeof prompt.uuid === 'string') ids.set(step.awaitUser, prompt.uuid);
      } else if ('awaitControl' in step) {
        const count = (awaited.get(step.awaitControl) || 0) + 1;
        awaited.set(step.awaitControl, count);
        await until(() => (arrived.get(step.awaitControl) || 0) >= count);
      } else if ('respond' in step) {
        await until(() => (unanswered.get(step.respond) || []).length > 0);
        answer(unanswered.get(step.respond).shift());
      } else if ('awaitReply' in step) await until(() => replies.has(step.awaitReply));
      else if ('pause' in step) await new Promise((resolve) => setTimeout(resolve, step.pause));
      else if ('awaitPath' in step) while (!fs.existsSync(step.awaitPath)) await new Promise((resolve) => setTimeout(resolve, 20));
      else if ('stream' in step) {
        // The pipe is kept full (waiting only while it is), so the reader finds a frame on every turn of its event loop.
        const line = JSON.stringify(step.stream) + '\n';
        for (const until = Date.now() + step.ms; Date.now() < until;) {
          if (!process.stdout.write(line)) await new Promise((resolve) => process.stdout.once('drain', resolve));
        }
      }
      else if ('stderr' in step) await new Promise((resolve) => process.stderr.write(step.stderr, resolve));
      else if ('kill' in step) await kill();
      else if ('exit' in step) return end(step.exit);
    }
  })();
}
`;

/** Write the executable; `log` has one JSON line per session launch with argv and environment variable names. */
export async function writeScriptedClaudeCodeExecutable(directory: string, behavior: ScriptedClaudeCodeExecutableBehavior)
  : Promise<Readonly<{ path: string; log: string; traffic: string; environment: Readonly<Record<string, string>> }>> {
  const path = join(directory, 'claude');
  const behaviorPath = join(directory, 'scripted-claude-behavior.json');
  const log = join(directory, 'scripted-claude-launches.jsonl');
  const traffic = join(directory, 'scripted-claude-traffic.jsonl');
  await writeFile(behaviorPath, JSON.stringify(behavior));
  await writeFile(log, '');
  await writeFile(traffic, '');
  await writeFile(path, `#!/usr/bin/env node\n${SCRIPT}`);
  await chmod(path, 0o755);
  return {
    path, log, traffic,
    environment: { SCRIPTED_CLAUDE_BEHAVIOR: behaviorPath, SCRIPTED_CLAUDE_LOG: log, SCRIPTED_CLAUDE_TRAFFIC: traffic },
  };
}
