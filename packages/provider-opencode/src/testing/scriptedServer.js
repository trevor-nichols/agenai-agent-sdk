// ------------------------------------------------------------------------------------------------
//                scriptedServer.js - Scripted `opencode` replaying recorded 2.2.5 server traffic - Node.js
// ------------------------------------------------------------------------------------------------

// Runs as the `opencode` executable the provider launches, or directly as an attached server. It reads its
// scenario from `OPENCODE_PEER_SCENARIO` (set by the wrapper `writeScriptedOpenCodeExecutable` writes), else
// `$XDG_CONFIG_HOME/opencode-peer/scenario.json`, and appends every request to `requests.jsonl` beside it. Recorded
// events replay in order; an event with a `gate` waits until the client performs that action.

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';

import { createGateNotices, createScriptedReplyAnswer, createScriptedRoutes, trackNativeState, trackPendingRequest } from './scriptedRoutes.js';
import { createScriptedResolution } from './scriptedSessionRoutes.js';

const scenarioPath = process.env.OPENCODE_PEER_SCENARIO
  ?? join(process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? '/nonexistent', '.config'), 'opencode-peer', 'scenario.json');
const root = dirname(scenarioPath);
const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'));
const record = (entry) => appendFileSync(join(root, 'requests.jsonl'), `${JSON.stringify(entry)}\n`);

if (process.argv[2] === '--version') {
  record({ kind: 'version', env: Object.keys(process.env).sort() });
  if (scenario.failVersion) fail(1);
  process.stdout.write(`opencode v${scenario.version ?? '2.2.5'}\n`);
  process.exit(0);
}
if (process.argv[2] !== 'serve') process.exit(64);
const expectEnv = Object.fromEntries(Object.entries(scenario.expectEnv ?? {}).map(([name, value]) => [name, process.env[name] === value]));
record({ kind: 'launch', pid: process.pid, args: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env).sort(), expectEnv,
  credential: scenario.credentialVariable ? process.env[scenario.credentialVariable] === scenario.credentialValue : null });

/** A failing OpenCode may print anything, its credential included, before it exits. */
function fail(code) {
  const noise = (scenario.noise ?? '').replaceAll('{secret}', process.env[scenario.credentialVariable] ?? '');
  if (noise) { writeSync(1, `${noise}\n`); writeSync(2, `${noise}\n`); }
  process.exit(code);
}
/** A pipe the provider reads takes part of a long write, or none while it is full; OpenCode's own writes arrive whole. */
function writeStderr(text) {
  let rest = Buffer.from(text, 'utf8');
  while (rest.length) {
    try {
      rest = rest.subarray(writeSync(2, rest));
    } catch (error) {
      if (error.code !== 'EAGAIN') throw error;
    }
  }
}
const launches = readFileSync(join(root, 'requests.jsonl'), 'utf8').split('\n').filter((line) => line.startsWith('{"kind":"launch"')).length;
if (scenario.failStartup || launches > (scenario.failStartupAfter ?? Infinity)) fail(2);
[scenario.stderr ?? []].flat().forEach((chunk, index) => (index ? setTimeout(() => writeStderr(chunk), index * 100) : writeStderr(chunk)));
if (scenario.spawnChild) {
  // OpenCode runs language servers, MCP servers and shells as its own children, and they start their own.
  const child = spawn('sh', ['-c', 'sleep 300 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] });
  record({ kind: 'child', pid: child.pid });
  child.stdout.once('data', (chunk) => record({ kind: 'grandchild', pid: Number(String(chunk).trim()) }));
}
// A tool OpenCode started in a process group of its own, which only OpenCode's own shutdown stops.
const tool = scenario.detachedTool ? spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }) : undefined;
if (tool) record({ kind: 'tool', pid: tool.pid });

/** Recorded paths name the sanitized workspace and home; the replay names this run's. */
const load = (file) => JSON.parse(readFileSync(file, 'utf8')
  .replaceAll('/srv/agenai/workspace', process.cwd()).replaceAll('/home/someone', process.env.HOME ?? '/home/someone'));
const catalogs = load(scenario.catalogs);
const recorded = scenario.events.flatMap((file) => load(file).events);
const resolution = createScriptedResolution({ scenario, catalogs, root, record });
const satisfied = new Set();
const clients = new Set();
const sessions = new Map(Object.entries(scenario.sessions ?? {}));
const decisions = new Map();
/** What the client answered a question with: OpenCode's `form.replied` carries that answer, or it sends `form.cancelled`. */
const formOutcomes = new Map();
const pending = new Map((scenario.pendingRequests ?? []).map((entry) => [entry.id, entry]));
/** `replyFailures: { id: n }`: that request's first n replies answer 503 and apply nothing. */
const replyFailures = { ...scenario.replyFailures };
const unavailable = (id) => (replyFailures[id] ?? 0) > 0 && replyFailures[id]-- > 0;
let interruptFailures = scenario.interruptFailures ?? 0;
/** `interruptEventsAfterActiveRead`: an acknowledged interrupt whose events wait for the client's activity read. */
let interruptAwaitsActiveRead = false;
let configReloaded = false;
let configReads = 0;
let reloadedConfigReads = 0;
let notInterrupted = scenario.notInterrupted ?? 0;
const lookupFailures = { ...scenario.sessionLookupFailures };
let sessionRecords = 0;
let agentWrites = 0;
let modelWrites = 0;
let unreadAfterSwitches = scenario.unreadAfterSwitches ?? 0;
let switched = false;
/** 2.2.5's refusals of a session switch, as its HTTP API encodes them. */
const refusals = {
  400: () => ({ _tag: 'InvalidRequestError', message: 'Expected a string, got null', kind: 'Payload' }),
  401: () => ({ _tag: 'UnauthorizedError', message: 'Authentication required' }),
  404: (id) => ({ _tag: 'SessionNotFoundError', sessionID: id, message: `Session not found: ${id}` }),
};
const dropped = new Set(scenario.droppedRequests ?? []);
const deletedInbox = new Set();
/** Running executions, entries the replay enqueued and did not settle, and sessions whose acknowledged interrupt has not settled. */
const [active, inboxPending, settling] = [new Set(), new Map(), new Set()];
const heldInterrupts = new Map();
/** With `persistReplay`, a restarted server continues the recording and keeps OpenCode's stored totals, as OpenCode does. */
const replayPath = join(root, 'replay.json');
const replay = scenario.persistReplay && existsSync(replayPath) ? JSON.parse(readFileSync(replayPath, 'utf8')) : { cursor: 0, sessions: {} };
for (const [id, session] of Object.entries(replay.sessions)) sessions.set(id, { ...sessions.get(id), ...session });
// OpenCode keeps an execution's claim across a shutdown and resumes it when it starts again.
for (const id of replay.active ?? []) active.add(id);
let cursor = replay.cursor;
let releasing = false;

function persist() {
  if (scenario.persistReplay) writeFileSync(replayPath, JSON.stringify({ cursor, sessions: Object.fromEntries(sessions), active: [...active] }));
}

function json(response, status, body) {
  response.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}
const routes = createScriptedRoutes({ scenario, catalogs, json, sessions, pending, deletedInbox, accountsPath: join(root, 'accounts.json'),
  active, inboxPending, send });
const gates = createGateNotices();
const answerReply = createScriptedReplyAnswer({ scenario, json, send, open, gates });
const failures = { inbox: { ...scenario.inboxCancelFailures }, lists: scenario.pendingListFailures ?? 0, malformed: scenario.malformedPendingLists ?? 0 };

/** Scripted failures of routes `scriptedRoutes.js` answers: an inbox cancel, and OpenCode's pending permission and form lists. */
function scriptedFailure(request, path, response) {
  const inbox = request.method === 'DELETE' ? /^\/api\/session\/[^/]+\/inbox\/([^/]+)$/u.exec(path) : null;
  const inboxId = inbox ? decodeURIComponent(inbox[1]) : undefined;
  const list = request.method === 'GET' && /^\/api\/session\/[^/]+\/(permission|form)$/u.test(path);
  if (inboxId !== undefined && (failures.inbox[inboxId] ?? 0) > 0) failures.inbox[inboxId] -= 1;
  else if (list && failures.lists > 0) failures.lists -= 1;
  else if (list && failures.malformed > 0) {
    failures.malformed -= 1;
    json(response, 200, { data: { pending: 'not a list' } });
    return true;
  } else return false;
  json(response, 503, { _tag: 'ServiceUnavailableError' });
  return true;
}

const catalogReads = {};
/** A catalog route's answer, as its next scripted read says: `delayMs` late, a `status`, or OpenCode exiting as it arrives. */
function catalogRead(path, response, answer) {
  const index = catalogReads[path] = (catalogReads[path] ?? -1) + 1;
  const read = scenario.catalogReads?.[path]?.[index] ?? {};
  if (read.exit) return fail(3);
  const reply = () => (read.status ? json(response, read.status, { _tag: 'ServiceUnavailableError' }) : answer());
  if (read.delayMs) setTimeout(reply, read.delayMs);
  else reply();
}

function send(event) {
  for (const client of clients) client.write(`data: ${JSON.stringify(event)}\n\n`);
}

/** Releases recorded events until one waits for a client action the provider has not taken. */
async function release() {
  if (releasing || clients.size === 0) return;
  releasing = true;
  try {
    while (cursor < recorded.length) {
      const { gate, event, rawFrameBytes, dropStream, pauseMs, stderrText, mcpServers, credentialsSaved } = recorded[cursor];
      // A recorded agent or model switch this run's client did not make is skipped once it prompts.
      if ((gate === 'agent' || gate === 'model') && !satisfied.has(gate) && satisfied.has('prompt')) {
        cursor += 1;
        continue;
      }
      if (gate && !satisfied.has(gate)) break;
      cursor += 1;
      if (gate) satisfied.delete(gate);
      if (pauseMs !== undefined) {
        // OpenCode doing nothing for a while: what the client does meanwhile reaches it before the next event.
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
        continue;
      }
      if (mcpServers !== undefined) {
        // OpenCode connecting or dropping MCP servers between two events: `GET /api/mcp` lists these from then on.
        catalogs.mcp.data = mcpServers.map((name) => ({ name, status: { status: 'connected' } }));
        continue;
      }
      if (credentialsSaved) {
        // Another client saving an account between two events, with no event OpenCode sends: `GET /api/credential`
        // lists the scenario's `lateCredentials` from then on.
        routes.credentialsUpdated();
        continue;
      }
      if (stderrText !== undefined) {
        // OpenCode writing to stderr between two events.
        writeSync(2, stderrText);
        continue;
      }
      if (rawFrameBytes !== undefined) {
        // One oversized frame in a single write: the stream must refuse it before parsing.
        const padding = 'a'.repeat(rawFrameBytes);
        for (const client of clients) client.write(`data: {"type":"session.text.delta","data":{"pad":"${padding}"}}\n\n`);
        continue;
      }
      if (dropStream) {
        persist();
        for (const client of [...clients]) client.destroy();
        clients.clear();
        break;
      }
      for (const field of ['inboxID', 'inputID', 'userMessageID', 'parentID']) {
        const id = messageIds.get(event.data?.[field]);
        if (id) event.data[field] = id;
      }
      if ((event.type === 'session.inbox.enqueued' || event.type === 'session.inbox.delivered') && deletedInbox.has(event.data.inboxID)) continue;
      if (event.type === 'integration.updated') routes.integrationsUpdated();
      if (event.type === 'credential.updated' || event.type === 'credential.switched') routes.credentialsUpdated();
      if (event.type === 'config.updated') configReloaded = true;
      if (event.type === 'session.inbox.delivered') record({ kind: 'delivered', inboxID: event.data.inboxID });
      trackPendingRequest(pending, event, dropped);
      trackNativeState(active, inboxPending, event);
      if (event.type === 'session.usage.updated' && sessions.has(event.data.sessionID)) sessions.get(event.data.sessionID).tokens = event.data.tokens;
      if (event.type === 'session.created' && event.data.parentID && !sessions.has(event.data.sessionID)) {
        sessions.set(event.data.sessionID, { id: event.data.sessionID, parentID: event.data.parentID, title: event.data.title });
      }
      persist();
      const replyDecision = event.type === 'permission.replied' ? decisions.get(event.data.requestID) : undefined;
      const formOutcome = event.type === 'form.replied' ? formOutcomes.get(event.data.id) : undefined;
      send(replyDecision ? { ...event, data: { ...event.data, reply: replyDecision } }
        : formOutcome?.cancelled ? { ...event, type: 'form.cancelled', data: { id: event.data.id, sessionID: event.data.sessionID } }
          : formOutcome ? { ...event, data: { ...event.data, answer: formOutcome.answer } } : event);
      if (gate) gates.sent(gate);
      // OpenCode crashing after it wrote an event: the bytes already written reach the client. An empty write may call
      // back before earlier chunks left the process, so the flush is an SSE comment, which clients skip.
      if (scenario.exitAfterEvent !== undefined && scenario.exitAfterEvent === event.id) {
        await Promise.all([...clients].map((client) => new Promise((resolve) => client.write(': flushed\n\n', resolve))));
        if (!scenario.exitDelayMs) fail(3);
        // OpenCode stops answering at once (it listens no more and its connections drop) and is seen exiting only later.
        server.close();
        server.closeAllConnections();
        setTimeout(() => fail(3), scenario.exitDelayMs);
        return;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    // Only the first launch exits once idle: a replacement stays, so what the provider does on it never races its exit.
    if (cursor === recorded.length && scenario.exitWhenIdleMs !== undefined && launches === 1) setTimeout(() => fail(3), scenario.exitWhenIdleMs);
  } finally {
    releasing = false;
  }
}

function open(gate) {
  satisfied.add(gate);
  void release();
}

const messageIds = new Map();
const submittedMessages = new Map();
const steerIds = new Set();
let fallbackSteer = 0;

function admitSteer(sessionId) {
  const queued = recorded.slice(cursor).find(({ gate, event }) => gate === 'steer' && event?.type === 'session.inbox.enqueued'
    && event.data.sessionID === sessionId && itemType(event) === 'user' && !steerIds.has(event.data.inboxID));
  let id = queued?.event.data.inboxID;
  if (!id) {
    do {
      fallbackSteer += 1;
      id = fallbackSteer === 1 ? 'msg_peer_steer' : `msg_peer_steer_${fallbackSteer}`;
    } while (steerIds.has(id));
  }
  steerIds.add(id);
  return id;
}
function inlineFile({ uri, source = { type: 'inline' }, name, description, mention }) {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$/u.exec(uri);
  if (!match) throw new TypeError('The scripted peer expects a base64 data URI for inline files.');
  const [, mime, data] = match;
  return { data, mime, source, name, description, mention };
}
function saveUserMessage(session, id, { text, files, agents, skills, metadata }) {
  const message = { id, type: 'user', time: { created: Date.now() }, text, files: files?.map(inlineFile), agents, skills, metadata };
  submittedMessages.set(JSON.stringify([session, id]), message);
  return message;
}
function answerAdmission(kind, response, item) {
  if (scenario.admissionResponses?.[kind]?.reset) response.socket.destroy();
  else json(response, 200, { data: item });
  return open(kind);
}
function userInboxItem(sessionID, { id, type, time, ...payload }) {
  return { id, sessionID, type, time, payload, delivery: 'steer' };
}
function assignedMessage(original, id) {
  if (!id) return original;
  messageIds.set(original, id);
  if (failures.inbox[original] !== undefined) failures.inbox[id] = failures.inbox[original];
  return id;
}

function firstEvent(type, predicate = () => true) {
  return recorded.slice(cursor).map((entry) => entry.event).find((event) => event?.type === type && predicate(event));
}
const itemType = (event) => (scenario.planted ? String(event.data.item?.type).replaceAll(scenario.planted, '') : event.data.item?.type);

async function body(request) {
  let text = '';
  for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : undefined;
}

/** Without `OPENCODE_PASSWORD` the server is unsecured, as an attached server started without one is. */
const expectedAuthorization = process.env.OPENCODE_PASSWORD
  ? `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`, 'utf8').toString('base64')}` : undefined;

async function handle(request, response) {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (expectedAuthorization !== undefined && request.headers.authorization !== expectedAuthorization) {
    json(response, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' });
    return;
  }
  const payload = await body(request);
  const path = url.pathname;
  record({ kind: 'request', method: request.method, path, query: Object.fromEntries(url.searchParams), body: payload });
  if (path === '/api/event') {
    if (scenario.eventsHeld) return;
    if (scenario.eventsDelayMs) await new Promise((resolve) => setTimeout(resolve, scenario.eventsDelayMs));
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    response.write(`data: ${JSON.stringify({ id: 'evt_peer_connected', type: 'server.connected', data: {} })}\n\n`);
    clients.add(response);
    request.on('close', () => clients.delete(response));
    void release();
    return;
  }
  const pendingInbox = /^\/api\/session\/([^/]+)\/inbox$/u.exec(path);
  if (pendingInbox && request.method === 'GET') {
    const data = [...inboxPending].filter(([, session]) => session === pendingInbox[1]).flatMap(([id, sessionID]) => {
      const message = submittedMessages.get(JSON.stringify([sessionID, id]));
      return message ? [userInboxItem(sessionID, message)] : [];
    });
    return json(response, 200, { data });
  }
  const message = /^\/api\/session\/([^/]+)\/message\/([^/]+)$/u.exec(path);
  if (message && request.method === 'GET') {
    const saved = submittedMessages.get(JSON.stringify([message[1], message[2]]));
    return saved ? json(response, 200, { data: saved }) : json(response, 404, undefined);
  }
  if (scriptedFailure(request, path, response)) return;
  if (routes(request, url, payload, response)) {
    if (interruptAwaitsActiveRead && path === '/api/session/active' && request.method === 'GET') {
      interruptAwaitsActiveRead = false;
      open('interrupt');
    }
    return;
  }
  if (path === '/api/info') {
    const answer = () => json(response, 200, { ...catalogs.info, version: scenario.infoWithoutVersion ? undefined : scenario.version ?? '2.2.5', pid: process.pid });
    if (scenario.infoDelayMs) setTimeout(answer, scenario.infoDelayMs);
    else answer();
    return;
  }
  if (path === '/api/agent') {
    if (scenario.agentDelayMs) await new Promise((resolve) => setTimeout(resolve, scenario.agentDelayMs));
    const agents = scenario.extraAgents ? { ...catalogs.agents, data: [...catalogs.agents.data, ...scenario.extraAgents] } : catalogs.agents;
    return catalogRead(path, response, () => json(response, 200, agents));
  }
  if (path === '/api/model') {
    return catalogRead(path, response, () => {
      resolution.modelsRead();
      json(response, 200, catalogs.models);
    });
  }
  if (path === '/api/model/default') {
    return catalogRead(path, response, () => json(response, 200, scenario.defaultModel === null ? { data: null } : catalogs.defaultModel));
  }
  if (path === '/api/config') {
    const index = configReloaded ? reloadedConfigReads++ : configReads++;
    const changes = [...scenario.configChanges ?? [], ...scenario.configChange ? [scenario.configChange] : []];
    const changed = configReloaded ? undefined : changes.filter((change) => index >= change.fromRead).sort((a, b) => a.fromRead - b.fromRead).at(-1)?.documents;
    const documents = (configReloaded ? scenario.reloadedConfig : undefined) ?? changed ?? scenario.config ?? [];
    const read = (configReloaded ? scenario.reloadedConfigReads?.[index] : scenario.configReads?.[index]) ?? {};
    if (read.stderr !== undefined) writeStderr(read.stderr);
    const answer = () => {
      if (read.exit) response.once('finish', () => fail(3));
      if (read.status) json(response, read.status, { _tag: 'ServiceUnavailableError' });
      else json(response, 200, documents);
    };
    if (read.delayMs) setTimeout(answer, read.delayMs);
    else answer();
    return;
  }
  if (path === '/api/mcp') return json(response, 200, catalogs.mcp);
  if (path === '/api/skill') return json(response, 200, catalogs.skills);
  if (path === '/api/command') return json(response, 200, catalogs.commands);
  if (path === '/api/session' && request.method === 'POST') {
    const id = scenario.rootSessionId;
    sessions.set(id, { id, metadata: payload?.metadata, location: payload?.location });
    persist();
    if (scenario.createResponseLost) return request.socket.destroy();
    return json(response, 200, { data: { ...catalogs.sessionCreated.data, id, metadata: payload?.metadata } });
  }
  const match = /^\/api\/session\/([^/]+)(?:\/(.*))?$/u.exec(path);
  if (!match) return json(response, 404, undefined);
  const [, sessionId, rest = ''] = match;
  const session = sessions.get(sessionId);
  if (!session) return json(response, 404, { _tag: 'SessionNotFoundError' });
  if (request.method === 'GET' && rest === '' && switched && unreadAfterSwitches > 0) {
    switched = false;
    unreadAfterSwitches -= 1;
    return json(response, 503, { _tag: 'ServiceUnavailableError' });
  }
  if (request.method === 'GET' && rest === '' && (lookupFailures[sessionId] ?? 0) > 0) {
    lookupFailures[sessionId] -= 1;
    return json(response, 503, { _tag: 'ServiceUnavailableError' });
  }
  if (request.method === 'GET' && rest === '') {
    const read = scenario.sessionRecordReads?.[sessionRecords++] ?? {};
    if (read.delayMs) await new Promise((resolve) => setTimeout(resolve, read.delayMs));
    const tokens = session.tokens ?? (sessionId === scenario.rootSessionId ? scenario.tokens : undefined);
    return json(response, 200, { data: { ...catalogs.sessionCreated.data, id: sessionId, metadata: session.metadata,
      ...(session.parentID ? { parentID: session.parentID } : {}),
      ...(session.agent ? { agent: session.agent } : {}), ...(session.model ? { model: session.model } : {}), ...(tokens ? { tokens } : {}),
      ...(session.revert ? { revert: session.revert } : {}) } });
  }
  const agentWrite = request.method === 'POST' && rest === 'agent' ? agentWrites++ : undefined;
  const modelWrite = request.method === 'POST' && rest === 'model' ? modelWrites++ : undefined;
  if ((agentWrite !== undefined && (scenario.rejectedAgents?.includes(payload?.agent) || scenario.rejectedAgentWrites?.includes(agentWrite)))
    || (modelWrite !== undefined && scenario.rejectedModelWrites?.includes(modelWrite))) {
    const status = scenario.refusal ?? 400;
    return json(response, status, refusals[status](sessionId));
  }
  if (request.method === 'POST' && (rest === 'agent' || rest === 'model')) {
    if (!scenario.ignoreSelections) {
      session[rest] = payload[rest];
      persist();
    }
    switched = true;
    if (agentWrite !== undefined && scenario.resetAgentWrites?.includes(agentWrite)) return response.socket.destroy();
    json(response, 204);
    return open(rest);
  }
  if (request.method === 'POST' && (rest === 'prompt' || rest === 'compact')) {
    const delay = scenario.admissionResponses?.[rest]?.delayMs;
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  if (request.method === 'POST' && rest === 'prompt') {
    if (payload?.delivery === 'steer' && scenario.steered) {
      if (scenario.steerResponseLost) return request.socket.destroy();
      const message = saveUserMessage(sessionId, admitSteer(sessionId), payload);
      // The receipt acknowledges a queued item even when the replay holds its enqueue notification.
      inboxPending.set(message.id, sessionId);
      json(response, 200, { data: userInboxItem(sessionId, message) });
      return open('steer');
    }
    const enqueued = firstEvent('session.inbox.enqueued', (event) => itemType(event) === 'user' && event.data.sessionID === sessionId);
    const message = saveUserMessage(sessionId, enqueued?.data.inboxID ?? 'msg_peer_prompt', payload);
    resolution.prompted(recorded, cursor, sessionId, session.model, enqueued);
    return answerAdmission('prompt', response, userInboxItem(sessionId, message));
  }
  if (request.method === 'POST' && rest === 'compact') {
    const enqueued = firstEvent('session.inbox.enqueued', (event) => itemType(event) === 'compaction');
    return answerAdmission('compact', response, { id: assignedMessage(enqueued?.data.inboxID ?? 'msg_peer_compact', payload.id),
      sessionID: sessionId, type: 'compaction', payload: {}, delivery: 'steer' });
  }
  if (request.method === 'POST' && rest === 'interrupt') {
    if (interruptFailures > 0) {
      interruptFailures -= 1;
      return json(response, 503, { _tag: 'ServiceUnavailableError' });
    }
    if (notInterrupted > 0 || settling.has(sessionId)) {
      if (!settling.has(sessionId)) notInterrupted -= 1;
      return json(response, 200, { interrupted: false });
    }
    json(response, 200, { interrupted: true });
    const settle = () => {
      settling.delete(sessionId);
      active.delete(sessionId);
      persist();
      if (scenario.interruptEventsAfterActiveRead) interruptAwaitsActiveRead = true;
      else open('interrupt');
    };
    if (scenario.interruptEventsHeld) {
      settling.add(sessionId);
      heldInterrupts.set(sessionId, settle);
      return;
    }
    if (scenario.interruptSettleMs === undefined) return settle();
    settling.add(sessionId);
    return void setTimeout(() => { record({ kind: 'interrupt-settled', sessionID: sessionId }); settle(); }, scenario.interruptSettleMs);
  }
  if (request.method === 'POST' && rest === 'interrupt/release' && scenario.interruptEventsHeld) {
    const settle = heldInterrupts.get(sessionId);
    heldInterrupts.delete(sessionId);
    settle?.();
    return json(response, 204);
  }
  const permission = /^permission\/([^/]+)\/reply$/u.exec(rest);
  if (request.method === 'POST' && permission) {
    const id = decodeURIComponent(permission[1]);
    if (scenario.unknownRequests?.includes(id)) {
      // OpenCode no longer holds it, so its pending list no longer names it either.
      pending.delete(id);
      return json(response, 404, { _tag: 'PermissionNotFoundError' });
    }
    if (unavailable(id)) return json(response, 503, { _tag: 'ServiceUnavailableError' });
    if (scenario.replies?.[id] === 'timeout_408') return json(response, 408, { _tag: 'RequestTimeoutError' });
    if (scenario.replies?.[id] === 'slow') await new Promise((resolve) => setTimeout(resolve, 500));
    pending.delete(id);
    if (!/^retired/u.test(scenario.replies?.[id] ?? '')) decisions.set(id, payload.decision);
    return answerReply(id, `permission:${id}`, sessionId, request, response,
      { id: `evt_peer_retired_${id}`, type: 'permission.replied', data: { sessionID: sessionId, requestID: id, reply: 'reject' } });
  }
  const form = /^form\/([^/]+)(\/reply)?$/u.exec(rest);
  if (form && (request.method === 'DELETE' || (request.method === 'POST' && form[2]))) {
    const id = decodeURIComponent(form[1]);
    if (unavailable(id)) return json(response, 503, { _tag: 'ServiceUnavailableError' });
    pending.delete(id);
    if (!/^retired/u.test(scenario.replies?.[id] ?? '')) formOutcomes.set(id, request.method === 'DELETE' ? { cancelled: true } : { answer: payload?.answer });
    return answerReply(id, `form:${id}`, sessionId, request, response,
      { id: `evt_peer_retired_${id}`, type: 'form.replied', data: { id, sessionID: sessionId, answer: { replaced: 'by another answer' } } });
  }
  // OpenCode 2.2.5 answers a route it does not have with an empty 404.
  json(response, 404, undefined);
}

/**
 * A handler that fails (a body cut off by a closed socket, a recording that throws) answers 500, or ends the socket
 * once headers went out, and says why on stderr; the server stays up, as OpenCode's does.
 */
const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    process.stderr.write(`scripted OpenCode server: ${request.method} ${request.url} failed: ${error?.stack ?? error}\n`);
    if (!response.headersSent) json(response, 500, { _tag: 'UnknownError', message: 'The scripted handler failed.' });
    else response.destroy();
  });
});
// Only the client ends a connection it holds idle. Ended here after Node's keep-alive timeout (5 s, which fetch reuses up to
// 3 s into), one can end just as a starved client writes on it: a prompt then fails with `other side closed`, unreceived.
server.keepAliveTimeout = 0;

// OpenCode 2.2.5 keeps its event stream alive with a comment frame every 15 seconds.
setInterval(() => { for (const client of clients) client.write(': heartbeat\n\n'); }, scenario.heartbeatMs ?? 15_000).unref();

// A provider killed outright leaves no one to stop this process group, so the scripted server exits once orphaned.
const launcher = process.ppid;
setInterval(() => { if (process.ppid !== launcher) process.exit(0); }, 500).unref();

setTimeout(() => server.listen(Number(process.env.OPENCODE_PEER_PORT ?? 0), '127.0.0.1', () => {
  process.stdout.write(`server listening on http://127.0.0.1:${server.address().port}\n`);
}), scenario.listenDelayMs ?? 0);
process.on('SIGTERM', () => {
  if (!tool && scenario.shutdownDelayMs !== undefined) {
    record({ kind: 'stopping' });
    setTimeout(() => process.exit(0), scenario.shutdownDelayMs);
    return;
  }
  if (!tool) process.exit(0);
  setTimeout(() => {
    tool.kill('SIGTERM');
    process.exit(0);
  }, scenario.detachedTool.shutdownMs);
});
