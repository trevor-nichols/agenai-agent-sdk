// ------------------------------------------------------------------------------------------------
//                index.ts - Scripted `opencode serve` over recorded OpenCode 2.2.5 traffic - Node.js
// ------------------------------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const OPENCODE_RECORDINGS = Object.freeze([
  'compaction', 'execution-failures', 'image-and-skill', 'model-variant', 'native-turn',
  'nested-subagents-interrupt', 'plan-agent', 'todos-mcp-question-subagent',
] as const);
export type OpenCodeRecording = (typeof OPENCODE_RECORDINGS)[number];
/** The OpenCode session the recordings were made in. */
export const OPENCODE_RECORDED_SESSION_ID = 'ses_e11507e3bffeNR1Ayg6XRkz7OK';

export interface OpenCodeRecordedEvent {
  readonly gate?: string;
  readonly event: Readonly<{ id?: string; type: string; data: Readonly<Record<string, unknown>> }>;
}

export type OpenCodeScriptedConfigRead = Readonly<{ stderr?: string; delayMs?: number; status?: number; exit?: boolean }>;

/** Replay instructions for the scripted server; every field but `events` is optional. */
export interface OpenCodeScriptedScenario {
  /**
   * Recording names, or event lists derived from them. A list entry may also be `{ rawFrameBytes }`, `{ dropStream: true }`,
   * `{ pauseMs }`, `{ stderrText }`, `{ mcpServers }`, the MCP servers OpenCode lists as connected from that point, or
   * `{ credentialsSaved: true }`, from which `GET /api/credential` lists `lateCredentials` with no event sent.
   */
  readonly events: readonly (OpenCodeRecording | readonly (OpenCodeRecordedEvent | Readonly<Record<string, unknown>>)[])[];
  readonly version?: string;
  readonly rootSessionId?: string;
  /** OpenCode sessions the server already holds (metadata, `parentID`, `tokens`). */
  readonly sessions?: Readonly<Record<string, unknown>>;
  /** The root session's cumulative tokens when the server starts. */
  readonly tokens?: unknown;
  /** OpenCode's configuration documents (`GET /api/config`), each `{ type, path, info }`. */
  readonly config?: readonly unknown[];
  /** What `GET /api/config` reports once the recording sent `config.updated`, as OpenCode after it reloads its configuration. */
  readonly reloadedConfig?: readonly unknown[];
  /**
   * Per `GET /api/config`, in order: `stderr` OpenCode writes as the read arrives, `delayMs` before it answers, `status`
   * it answers instead of the documents, and `exit`: OpenCode exits once the answer left.
   */
  readonly configReads?: readonly OpenCodeScriptedConfigRead[];
  /** The same, per `GET /api/config` once the recording sent `config.updated`. */
  readonly reloadedConfigReads?: readonly OpenCodeScriptedConfigRead[];
  /**
   * OpenCode's provider records (`GET /api/provider/{id}`), as `{ data: [{ id, integrationID, activation, ... }] }`;
   * `GET /api/provider` lists those `enabled` and those whose integration has a connection.
   */
  readonly providers?: Readonly<Record<string, unknown>>;
  readonly catalogs?: Readonly<Record<string, unknown>>;
  readonly integrations?: Readonly<Record<string, unknown>>;
  /**
   * Per `<integration>:<method>`: `{ polls, outcome: complete|failed|expired|lost|pending|unavailable, saveAccount, mode, url,
   * instructions, cancelFailures, dropStart, refuseStart, savingOnCancel, sweptOnCancel, interim }`; the first `cancelFailures` cancels answer 503; `unavailable`
   * status reads answer 503. `dropStart`: OpenCode creates the attempt and the connection drops before it answers.
   * `refuseStart`: OpenCode answers the start 400 and creates no attempt.
   * `savingOnCancel`: OpenCode is saving the account when the cancel arrives, so the cancel changes nothing and the attempt completes;
   * `'slow'`: the attempt still reads pending right after the cancel and completes on the read after.
   * `sweptOnCancel`: OpenCode completed the login, saved the account and swept the attempt just as the cancel arrives.
   * `interim`: the status OpenCode reports instead of `pending` until `polls` pass, as a later OpenCode might.
   */
  readonly oauth?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Variables the launch record compares with what OpenCode received, as booleans only. */
  readonly expectEnv?: Readonly<Record<string, string>>;
  readonly credentialVariable?: string;
  readonly credentialValue?: string;
  readonly ignoreSelections?: boolean;
  readonly exitAfterEvent?: string;
  /** With `exitAfterEvent`: OpenCode stops answering after that event and exits this many milliseconds later. */
  readonly exitDelayMs?: number;
  /** The first launch exits this many milliseconds after its recording is spent; a replacement stays. */
  readonly exitWhenIdleMs?: number;
  readonly failStartup?: boolean;
  /** Launches after the first this many exit during startup, as with `failStartup`. */
  readonly failStartupAfter?: number;
  /** `opencode --version` prints `noise` and exits 1 instead of reporting a version. */
  readonly failVersion?: boolean;
  /** `GET /api/info` leaves out `version`, as an OpenCode that stopped reporting it there would answer. */
  readonly infoWithoutVersion?: boolean;
  /** Printed to stdout and stderr before a planned exit; `{secret}` stands for `credentialVariable`'s value. */
  readonly noise?: string;
  /** Written to stderr at startup; several chunks are written 100 ms apart, so they arrive as separate reads. */
  readonly stderr?: string | readonly string[];
  /** OpenCode listens (and reports its address) this many milliseconds after it starts. */
  readonly listenDelayMs?: number;
  /** `GET /api/event` never answers its headers. */
  readonly eventsHeld?: boolean;
  /** `GET /api/agent` answers this many milliseconds late. */
  readonly agentDelayMs?: number;
  /** `GET /api/info` answers this many milliseconds late. */
  readonly infoDelayMs?: number;
  /** Per `GET /api/session` list read (a resumed session's subagents), in order: an answer `delayMs` late, or a `status`. */
  readonly sessionListReads?: readonly OpenCodeScriptedConfigRead[];
  /** Per `GET /api/session/{id}` read (a session's record), in order: an answer `delayMs` late. */
  readonly sessionRecordReads?: readonly OpenCodeScriptedConfigRead[];
  /** `GET /api/event` answers its headers this many milliseconds late. */
  readonly eventsDelayMs?: number;
  /** Per read of `/api/agent`, `/api/model` or `/api/model/default`, in order: an answer `delayMs` late, a `status`, or `exit` as it arrives. */
  readonly catalogReads?: Readonly<Partial<Record<'/api/agent' | '/api/model' | '/api/model/default', readonly OpenCodeScriptedConfigRead[]>>>;
  /**
   * Model lists OpenCode switches to, in order: each `armModelChange()` makes the next `GET /api/model` list that change's
   * `models` from then on, the prompt's resolution (`resolveVariants`) included. Injected: the order of a listing and a read.
   */
  readonly modelChanges?: readonly Readonly<{ models: readonly unknown[] }>[];
  /**
   * A prompt resolves the session's stored model as OpenCode does: a concrete variant its row lacks fails the execution
   * after delivery with `provider.no-route` (`scriptedResolution.js`).
   */
  readonly resolveVariants?: boolean;
  /** From the `fromRead`th `GET /api/config` (counting from 0), OpenCode reports `documents`: its configuration changed. */
  readonly configChange?: Readonly<{ fromRead: number; documents: readonly unknown[] }>;
  /** Agents OpenCode lists beside the recorded ones. */
  readonly extraAgents?: readonly Readonly<Record<string, unknown>>[];
  /**
   * Agents a session switch to (`POST /api/session/{id}/agent`) is refused for, with one of 2.2.5's own refusals there,
   * each before it applies anything (`refusal`: 400 `InvalidRequestError`, the default, 401 `UnauthorizedError`, 404
   * `SessionNotFoundError`). 2.2.5 itself validates no agent name.
   */
  readonly rejectedAgents?: readonly string[];
  /** `GET /api/provider` answers 404, as an OpenCode without the route does. */
  readonly providersAbsent?: boolean;
  /** `GET /api/provider`'s records for each read in turn (the last for every later one), in place of `providers`. */
  readonly providerReads?: readonly Readonly<Record<string, unknown>>[];
  readonly refusal?: 400 | 401 | 404;
  /** How many session reads (`GET /api/session/{id}`) after an answered switch fail with 503, each once after its switch. */
  readonly unreadAfterSwitches?: number;
  /** `ignored`: a session update (`PATCH /api/session/{id}`) answers 204 and applies nothing. */
  readonly metadataUpdates?: 'ignored';
  /** Agent switches refused by their order (counting from 0), whatever agent they name. */
  readonly rejectedAgentWrites?: readonly number[];
  /** Model switches (`POST /api/session/{id}/model`) refused by their order (counting from 0), with `refusal`, before they apply anything. */
  readonly rejectedModelWrites?: readonly number[];
  /** Reset the HTTP response after persisting these agent switches, by zero-based dispatch order. */
  readonly resetAgentWrites?: readonly number[];
  /** Delay the exit on SIGTERM after recording that shutdown has begun. */
  readonly shutdownDelayMs?: number;
  /** As `configChange`, several: each from its `fromRead` on, the latest one begun winning. */
  readonly configChanges?: readonly Readonly<{ fromRead: number; documents: readonly unknown[] }>[];
  readonly spawnChild?: boolean;
  /**
   * The server starts a tool in a process group of its own (recorded `tool`), and on `SIGTERM` stops it after
   * `shutdownMs` of its own shutdown, then exits: only that shutdown, given its grace, stops it.
   */
  readonly detachedTool?: Readonly<{ shutdownMs: number }>;
  /** A steer prompt is accepted as inbox entry `msg_peer_steer` and opens the `steer` gate. */
  readonly steered?: boolean;
  /** With `steered`, the connection drops before OpenCode answers a steer. */
  readonly steerResponseLost?: boolean;
  /** Delay acknowledgement, or reset the HTTP response after admission while the recording continues on SSE. */
  readonly admissionResponses?: Readonly<Partial<Record<'prompt' | 'compact', { delayMs?: number; reset?: boolean }>>>;
  readonly droppedRequests?: readonly string[];
  readonly unknownRequests?: readonly string[];
  /** The first this many `DELETE /api/credential/{id}` calls answer 503 and remove nothing. */
  readonly credentialRemovalFailures?: number;
  /** The peer applies the removal, then closes the connection before answering. */
  readonly resetCredentialRemovalResponse?: boolean;
  /** `GET /api/credential`'s saved accounts (`Credential.Entry`), in place of a key account for each credential connection. */
  readonly savedCredentials?: readonly Readonly<Record<string, unknown>>[];
  /**
   * Accounts listed from the `credential.updated` or `credential.switched` the scripted turn sends, or its
   * `{ credentialsSaved: true }`, as when another client saves one.
   */
  readonly lateCredentials?: readonly Readonly<Record<string, unknown>>[];
  /** Every `GET /api/credential` answers this status, from the `credentialStatusFromRead`th (counting from 0) on. */
  readonly credentialStatus?: number;
  readonly credentialStatusFromRead?: number;
  /**
   * How OpenCode answers a permission or question reply: `echo_first` sends the reply's own event, then 204
   * (`echo_then_ended` also ends the execution before the 204);
   * `retired_first` and `retired_404` settle it first (its own reject, or another answer) and then answer 204 or 404;
   * `ended_first` ends the execution first; `deleted_first` deletes the session first; `no_response` applies the reply and drops the connection; `redirect` answers
   * 307 to an endpoint that answers 204; `slow` keeps listing the request as pending for 500 ms before applying the reply;
   * `timeout_408` answers 408 and applies nothing.
   */
  readonly replies?: Readonly<Record<string, 'echo_first' | 'echo_then_ended' | 'retired_first' | 'retired_404' | 'ended_first'
    | 'deleted_first' | 'no_response' | 'redirect' | 'slow' | 'timeout_408'>>;
  /** Per request id: the first this many replies answer 503 and apply nothing. */
  readonly replyFailures?: Readonly<Record<string, number>>;
  /** Requests OpenCode already holds when the server starts, as its pending lists report them. */
  readonly pendingRequests?: readonly Readonly<{ kind: 'permission' | 'form'; id: string; sessionID: string }>[];
  /** The first this many `POST /api/session/{id}/interrupt` calls answer 503. */
  readonly interruptFailures?: number;
  /** The next this many interrupts answer `{ interrupted: false }`, OpenCode's idle no-op, and interrupt nothing. */
  readonly notInterrupted?: number;
  /** An acknowledged interrupt settles (its `interrupt` gate opens) this many milliseconds later; meanwhile interrupts answer `false`. */
  readonly interruptSettleMs?: number;
  /**
   * An acknowledged interrupt's events (its `interrupt` gate) wait for the next `GET /api/session/active`, which already
   * lists the session inactive: the client checks OpenCode's activity before OpenCode's own events confirm it.
   */
  readonly interruptEventsAfterActiveRead?: boolean;
  /** Keeps an acknowledged interrupt active until the test posts to `/api/session/{id}/interrupt/release`. */
  readonly interruptEventsHeld?: boolean;
  /** Set to false to omit the `session.inbox.cancelled` event. A successful cancel still removes its session's pending item. */
  readonly inboxCancelEvents?: boolean;
  /** Per inbox id: the first this many `DELETE /api/session/{id}/inbox/{inboxID}` calls answer 503 and cancel nothing. */
  readonly inboxCancelFailures?: Readonly<Record<string, number>>;
  /** The first this many reads of OpenCode's pending permission or form lists answer 503. */
  readonly pendingListFailures?: number;
  /** The next this many pending-list reads answer 200 with a `data` that is not a list. */
  readonly malformedPendingLists?: number;
  /** Every pending-list read answers after this many milliseconds. */
  readonly pendingListDelayMs?: number;
  /** `POST /api/session` creates the session, then drops the connection before answering. */
  readonly createResponseLost?: boolean;
  /** Per session id: the first this many `GET /api/session/{id}` calls answer 503. */
  readonly sessionLookupFailures?: Readonly<Record<string, number>>;
  /** Sessions `GET /api/session` leaves out, as for one created after the list was read. */
  readonly unlisted?: readonly string[];
  readonly heartbeatMs?: number;
  /** A restarted server continues the recording and reports the totals it last replayed, as OpenCode keeps them. */
  readonly persistReplay?: boolean;
  /** `null`: OpenCode has no default model; a record is the `data` `GET /api/model/default` answers, such as `{ providerID }`. */
  readonly defaultModel?: Readonly<Record<string, unknown>> | null;
  /** Per session id, its messages oldest first (`GET /api/session/{id}/message`); a fork copies those before `before`. */
  readonly messages?: Readonly<Record<string, readonly Readonly<{ id: string; type: string }>[]>>;
  /** The id `POST /api/session/{id}/fork` gives the new session. */
  readonly forkSessionId?: string;
  /** Routes (`METHOD path`) left out of the OpenAPI document `GET /openapi.json` serves, as an OpenCode without them. */
  readonly unadvertised?: readonly string[];
  /** `false`: `GET /openapi.json` answers 404, as an OpenCode that publishes no document; `'held'`: it never answers. */
  readonly openapi?: false | 'held';
  /** The `data` of `GET /api/experimental/usage/limits` (absent: `null`, no Console sign-in), or an error status it answers. */
  readonly usageLimits?: unknown;
  /** A value a test planted in the recorded strings; finding the inbox entry a prompt or compaction enqueued disregards it. */
  readonly planted?: string;
}

export interface OpenCodeScriptedRequests {
  /** Every launch, request and delivery the scripted server recorded, oldest first. */
  readonly requests: () => readonly Readonly<Record<string, any>>[];
  /** The scenario's next `modelChanges` entry takes effect at the next `GET /api/model`. */
  readonly armModelChange: () => void;
}

const SERVER = fileURLToPath(new URL('./scriptedServer.js', import.meta.url));
const RECORDINGS = fileURLToPath(new URL('../../fixtures/v2.2.5/', import.meta.url));

export function openCodeRecordingPath(name: OpenCodeRecording | 'catalogs' | 'authentication'): string {
  return join(RECORDINGS, `${name}.json`);
}

export function readOpenCodeRecording(name: OpenCodeRecording): readonly OpenCodeRecordedEvent[] {
  return (JSON.parse(readFileSync(openCodeRecordingPath(name), 'utf8')) as { events: OpenCodeRecordedEvent[] }).events;
}

/** Writes the scenario beside its request log and returns the scenario path. */
function writeScenario(directory: string, scenario: OpenCodeScriptedScenario): string {
  const peer = join(directory, 'opencode-peer');
  mkdirSync(peer, { recursive: true });
  const events = scenario.events.map((entry, index) => {
    if (typeof entry === 'string') return openCodeRecordingPath(entry);
    const file = join(peer, `events-${index}.json`);
    writeFileSync(file, JSON.stringify({ events: entry }));
    return file;
  });
  const catalogs = scenario.catalogs ? join(peer, 'catalogs.json') : openCodeRecordingPath('catalogs');
  if (scenario.catalogs) writeFileSync(catalogs, JSON.stringify(scenario.catalogs));
  const path = join(peer, 'scenario.json');
  writeFileSync(path, JSON.stringify({ rootSessionId: OPENCODE_RECORDED_SESSION_ID, ...scenario, events, catalogs }));
  return path;
}

function requestsOf(scenarioPath: string): OpenCodeScriptedRequests {
  const log = join(scenarioPath, '..', 'requests.jsonl');
  return {
    requests() {
      // The server appends while a test reads: a last line without its newline is still being written.
      const text = existsSync(log) ? readFileSync(log, 'utf8') : '';
      return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    armModelChange: () => writeFileSync(join(scenarioPath, '..', 'model-change.armed'), ''),
  };
}

/** An executable `opencode` in `directory` that the provider spawns like the real one; use its path as `binaryPath`. */
export function writeScriptedOpenCodeExecutable(input: Readonly<{
  directory: string;
  scenario?: OpenCodeScriptedScenario;
  recording?: OpenCodeRecording;
}>): OpenCodeScriptedRequests & Readonly<{ binaryPath: string }> {
  const scenarioPath = writeScenario(input.directory, input.scenario ?? { events: [input.recording ?? 'native-turn'] });
  const binaryPath = join(input.directory, 'opencode');
  // Node runs it directly, like OpenCode's own binary: a shell (Linux's dash) would drop names such as `302AI_API_KEY`.
  writeFileSync(binaryPath, `#!${process.execPath}\nprocess.env.OPENCODE_PEER_SCENARIO = ${JSON.stringify(scenarioPath)};\n`
    + `import(${JSON.stringify(pathToFileURL(SERVER).href)});\n`, { mode: 0o755 });
  return Object.freeze({ binaryPath, ...requestsOf(scenarioPath) });
}

export interface ScriptedOpenCodeServer extends OpenCodeScriptedRequests {
  readonly url: string;
  readonly password?: string;
  readonly pid: number;
  readonly stop: () => Promise<void>;
  /** What the server wrote to stderr (its last 16 KiB) and how it exited, once it did: a failure's cause, named. */
  readonly diagnostics: () => Readonly<{ stderr: string; exitCode: number | null; signal: NodeJS.Signals | null; exited: boolean }>;
}

/** A scripted `opencode serve` started directly, for attach mode; unsecured unless a password is given. */
export async function startScriptedOpenCodeServer(input: Readonly<{
  directory: string;
  /** The server's own directory; recorded workspace paths name it. Default `directory`. */
  cwd?: string;
  scenario?: OpenCodeScriptedScenario;
  recording?: OpenCodeRecording;
  password?: string;
  /** A fixed port, so a server stopped mid-test can come back at the same URL. Default an ephemeral port. */
  port?: number;
}>): Promise<ScriptedOpenCodeServer> {
  const scenarioPath = writeScenario(input.directory, input.scenario ?? { events: [input.recording ?? 'native-turn'] });
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: input.directory, OPENCODE_PEER_SCENARIO: scenarioPath };
  if (input.password !== undefined) env.OPENCODE_PASSWORD = input.password;
  if (input.port !== undefined) env.OPENCODE_PEER_PORT = String(input.port);
  const child = spawn(process.execPath, [SERVER, 'serve'], { cwd: input.cwd ?? input.directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  let stopping = false;
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-16_384); });
  const told = () => `${child.signalCode ?? `code ${child.exitCode}`}${stderr ? `; its stderr:\n${stderr}` : ''}`;
  // A server that exits before it is stopped, or wrote to stderr, says so in the test's own output beside its failure.
  const exited = new Promise<void>((resolve) => child.once('exit', () => {
    if (!stopping || stderr) process.stderr.write(`The scripted OpenCode server (pid ${child.pid}) exited ${stopping ? 'when stopped' : 'unexpectedly'} with ${told()}\n`);
    resolve();
  }));
  const url = await new Promise<string>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`The scripted OpenCode server did not start${stderr ? `; its stderr:\n${stderr}` : ''}.`)), 10_000);
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`The scripted OpenCode server exited with ${told()}.`)); });
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const match = /server listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(output);
      if (match) { clearTimeout(timer); resolve(match[1]!); }
    });
  });
  return Object.freeze({
    url, pid: child.pid ?? 0, ...requestsOf(scenarioPath),
    ...(input.password === undefined ? {} : { password: input.password }),
    async stop() {
      stopping = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    },
    diagnostics: () => ({ stderr, exitCode: child.exitCode, signal: child.signalCode, exited: child.exitCode !== null || child.signalCode !== null }),
  });
}
