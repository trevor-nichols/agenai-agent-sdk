// ------------------------------------------------------------------------------------------------
//                scriptedRoutes.js - OpenCode 2.2.5 integration, credential, inbox, pending-list and reply routes
// ------------------------------------------------------------------------------------------------

// Shapes follow the installed OpenCode 2.2.5 (`fixtures/v2.2.5/authentication.json`): `Integration.Attempt`,
// `Integration.AttemptStatus` (pending, complete, failed, expired) and `Connection.Info` (credential or env).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { createScriptedSessionRoutes } from './scriptedSessionRoutes.js';

const ATTEMPT_TIME = Object.freeze({ created: 1795098943191, expires: 1795099543191 });

export function createScriptedRoutes({ scenario, catalogs, json, sessions, pending, deletedInbox, accountsPath, active, inboxPending, send }) {
  const sessionRoutes = createScriptedSessionRoutes({ scenario, catalogs, json, sessions });
  // OpenCode keeps saved accounts in its own store, so a later server in the same home lists what earlier ones saved.
  const stored = existsSync(accountsPath) ? JSON.parse(readFileSync(accountsPath, 'utf8')) : undefined;
  const integrations = stored?.integrations ?? structuredClone(scenario.integrations ?? catalogs.integrations ?? { data: [] });
  let removalFailures = stored?.removalFailures ?? scenario.credentialRemovalFailures ?? 0;
  const keep = () => writeFileSync(accountsPath, JSON.stringify({ integrations, removalFailures }));
  const attempts = new Map();
  let started = 0;
  let accounts = integrations.data.reduce((count, entry) => count + entry.connections.length, 0);
  // OpenCode registers its plugins when a request first reaches the directory: the integration list waits for them,
  // while a single integration answers 404 and an OAuth start answers 500 until then.
  let bootstrapped = false;
  let lateAdded = false;

  function integration(id) {
    return integrations.data.find((entry) => entry.id === id);
  }

  function saveAccount(id, method) {
    accounts += 1;
    const entry = integration(id);
    const credential = { type: 'credential', id: `cred_scripted${String(accounts).padStart(4, '0')}`, label: entry?.name ?? id, method };
    entry?.connections.push(credential);
    keep();
    return credential;
  }

  function oauthStart(id, payload, response) {
    const entry = integration(id);
    const method = entry?.methods.find((candidate) => candidate.type === 'oauth' && candidate.id === payload?.methodID);
    if (!method || !bootstrapped) return json(response, 500, undefined);
    const script = scenario.oauth?.[`${id}:${method.id}`] ?? {};
    // One of the errors OpenCode 2.2.5 declares for the start (400, 401, 404): the provider's authorization failed first.
    if (script.refuseStart) return json(response, 400, { _tag: 'IntegrationAuthorizationError', message: 'Authorization failed' });
    const attemptID = `con_scripted${String(++started).padStart(4, '0')}`;
    attempts.set(attemptID, { id, method: method.id, polls: 0, script });
    // OpenCode created the attempt; the connection drops before its answer arrives.
    if (script.dropStart) return response.destroy();
    const device = /device|headless/u.test(method.id);
    return json(response, 200, { location: { directory: process.cwd() }, data: {
      attemptID,
      url: script.url ?? (device ? 'https://auth.example.com/device?user_code=ABCD-EFGH' : 'https://auth.example.com/oauth/authorize?state=scripted'),
      instructions: script.instructions ?? (device ? 'Enter code: ABCD-EFGH' : 'Complete authorization in your browser.'),
      mode: script.mode ?? 'auto',
      time: ATTEMPT_TIME,
    } });
  }

  /**
   * The attempt stays `pending` for `polls` reads, then reports the scripted outcome, and keeps reporting it as OpenCode does
   * until it sweeps the attempt; `unavailable` answers 503 and keeps it pending.
   */
  function oauthStatus(id, attemptID, response) {
    const attempt = attempts.get(attemptID);
    if (!attempt || attempt.id !== id) {
      return json(response, 404, { _tag: 'IntegrationAttemptNotFoundError', integrationID: id, attemptID, message: `OAuth attempt not found: ${attemptID}` });
    }
    attempt.polls += 1;
    const waiting = attempt.script.interim ?? 'pending';
    const outcome = attempt.done ?? (attempt.polls > (attempt.script.polls ?? 1) ? attempt.script.outcome ?? 'pending' : waiting);
    if (outcome === 'unavailable') return json(response, 503, { _tag: 'ServiceUnavailableError' });
    if (outcome === 'lost') {
      attempts.delete(attemptID);
      return json(response, 404, { _tag: 'IntegrationAttemptNotFoundError', integrationID: id, attemptID, message: `OAuth attempt not found: ${attemptID}` });
    }
    if (outcome !== 'pending' && outcome !== waiting) attempt.done = outcome;
    if (outcome === 'complete' && attempt.script.saveAccount !== false && !attempt.saved) {
      attempt.saved = true;
      saveAccount(id, 'oauth');
    }
    return json(response, 200, { location: { directory: process.cwd() }, data: {
      status: outcome, time: ATTEMPT_TIME, ...(outcome === 'failed' ? { message: 'provider refused the login sk-scripted-secret-0001' } : {}),
    } });
  }

  let sessionLists = 0;
  let providerReads = 0;
  let credentialReads = 0;
  let lateCredentials = [];
  /** OpenCode's session list, as the scenario's next `sessionListReads` entry says: `delayMs` late, or a `status`. */
  function sessionList(url, response) {
    const read = scenario.sessionListReads?.[sessionLists++] ?? {};
    const parentID = url.searchParams.get('parentID');
    const answer = () => {
      if (read.status) return json(response, read.status, { _tag: 'ServiceUnavailableError' });
      const data = [...sessions.values()].filter((session) => (parentID === null || session.parentID === parentID)
        && !scenario.unlisted?.includes(session.id))
        .map((session) => ({ ...catalogs.sessionCreated.data, ...session }));
      return json(response, 200, { data, cursor: { previous: null, next: null } });
    };
    if (read.delayMs) setTimeout(answer, read.delayMs);
    else answer();
  }

  /**
   * Answers one of these routes and returns true; the main server handles the rest. `integrationsUpdated` adds the
   * scenario's `lateIntegrations` as OpenCode registers plugins after it listens, before it sends `integration.updated`.
   */
  return Object.assign(function handle(request, url, payload, response) {
    const path = url.pathname;
    const reply = (status, body) => { json(response, status, body); return true; };
    const located = (body) => ({ location: { directory: process.cwd() }, ...body });
    if (path === '/api/redirect-sink') return reply(204, undefined);
    if (sessionRoutes(request, url, payload, response)) return true;
    if (path === '/api/model/default' && request.method === 'GET' && scenario.defaultModel) return reply(200, located({ data: scenario.defaultModel }));
    if (path === '/api/provider' && request.method === 'GET') {
      // OpenCode 2.2.5 answers a route it does not have with an empty 404.
      if (scenario.providersAbsent) return reply(404, undefined);
      // OpenCode 2.2.5 lists the providers it activated: `enabled` by its configuration (its free `opencode` provider),
      // or `auto` with a connection (a saved account or a variable).
      const connected = (record) => integrations.data.some((entry) => entry.id === record.integrationID && entry.connections.length > 0);
      const reads = scenario.providerReads;
      const records = reads ? reads[Math.min(providerReads++, reads.length - 1)] : scenario.providers ?? catalogs.providers ?? { data: [] };
      return reply(200, located({ data: records.data.filter((record) => record.activation === 'enabled' || connected(record)) }));
    }
    const provider = /^\/api\/provider\/([^/]+)$/u.exec(path);
    if (provider && request.method === 'GET') {
      // OpenCode 2.2.5's provider record links a provider to its integration (`integrationID`).
      const id = decodeURIComponent(provider[1]);
      const entry = (scenario.providers ?? catalogs.providers ?? { data: [] }).data.find((candidate) => candidate.id === id);
      return entry ? reply(200, located({ data: entry })) : reply(404, { _tag: 'ProviderNotFoundError', providerID: id });
    }
    if (path === '/api/integration' && request.method === 'GET') {
      bootstrapped = true;
      if (!lateAdded || !scenario.lateIntegrationsDelayMs) return reply(200, located(integrations));
      setTimeout(() => reply(200, located(integrations)), scenario.lateIntegrationsDelayMs);
      return true;
    }
    if (path === '/api/credential' && request.method === 'GET') {
      // OpenCode 2.2.5's `credential.list`: every saved account with its key material.
      if (scenario.credentialStatus && credentialReads++ >= (scenario.credentialStatusFromRead ?? 0)) return reply(scenario.credentialStatus, { _tag: 'ServiceUnavailableError' });
      const saved = scenario.savedCredentials ?? integrations.data.flatMap((entry) => entry.connections.filter((connection) => connection.type === 'credential')
        .map((connection) => ({ id: connection.id, integrationID: entry.id, label: connection.label, active: true,
          value: { type: 'key', key: 'sk-scripted-stored-key-0001' } })));
      return reply(200, { data: [...saved, ...lateCredentials] });
    }
    const credential = /^\/api\/credential\/([^/]+)$/u.exec(path);
    if (credential && request.method === 'DELETE') {
      // OpenCode 2.2.5's `credential.remove`: 204 whether or not the account still exists.
      if (removalFailures > 0) {
        removalFailures -= 1;
        keep();
        return reply(503, { _tag: 'ServiceUnavailableError' });
      }
      const id = decodeURIComponent(credential[1]);
      for (const entry of integrations.data) entry.connections = entry.connections.filter((connection) => connection.id !== id);
      keep();
      if (scenario.resetCredentialRemovalResponse) {
        response.socket.destroy();
        return true;
      }
      return reply(204, undefined);
    }
    if (path === '/api/session' && request.method === 'GET') {
      sessionList(url, response);
      return true;
    }
    if (path === '/api/session/active' && request.method === 'GET') {
      return reply(200, { data: Object.fromEntries([...active].map((id) => [id, { type: 'running' }])) });
    }
    const match = /^\/api\/integration\/([^/]+)(?:\/connect\/(oauth|key)(?:\/([^/]+))?)?$/u.exec(path);
    if (match) {
      const [, id, kind, attemptID] = match;
      if (!kind && request.method === 'GET') {
        const entry = bootstrapped ? integration(id) : undefined;
        return entry ? reply(200, located({ data: entry })) : reply(404, { _tag: 'IntegrationNotFoundError', integrationID: id });
      }
      if (kind === 'key' && request.method === 'POST') {
        saveAccount(id, 'key');
        return reply(204, undefined);
      }
      if (kind === 'oauth' && !attemptID && request.method === 'POST') {
        oauthStart(id, payload, response);
        return true;
      }
      if (kind === 'oauth' && attemptID && request.method === 'GET') {
        oauthStatus(id, attemptID, response);
        return true;
      }
      if (kind === 'oauth' && attemptID && request.method === 'DELETE') {
        // OpenCode 2.2.5's cancel answers 204 for any attempt id; it removes only a pending attempt it is not already saving.
        const attempt = attempts.get(attemptID);
        if (attempt && (attempt.script.cancelFailures ?? 0) > (attempt.cancelFailed ?? 0)) {
          attempt.cancelFailed = (attempt.cancelFailed ?? 0) + 1;
          return reply(503, { _tag: 'ServiceUnavailableError' });
        }
        if (attempt?.script.savingOnCancel === 'slow' && !attempt.done) {
          if (!attempt.saving) attempt.script = { ...attempt.script, polls: attempt.polls + 1, outcome: 'complete' };
          attempt.saving = true;
        } else if (attempt?.script.savingOnCancel && !attempt.done) {
          attempt.done = 'complete';
          attempt.saved = true;
          saveAccount(id, 'oauth');
        } else if (attempt?.script.sweptOnCancel && !attempt.done) {
          saveAccount(id, 'oauth');
          attempts.delete(attemptID);
        } else if (attempt && !attempt.done) {
          attempts.delete(attemptID);
        }
        return reply(204, undefined);
      }
    }
    const session = /^\/api\/session\/([^/]+)\/(permission|form|inbox)(?:\/([^/]+))?$/u.exec(path);
    if (session && request.method === 'GET' && !session[3] && session[2] !== 'inbox') {
      const [, sessionID, kind] = session;
      const answer = () => reply(200, { data: [...pending.values()].filter((entry) => entry.kind === kind && entry.sessionID === sessionID)
        .map((entry) => ({ id: entry.id, sessionID })) });
      if (!scenario.pendingListDelayMs) return answer();
      setTimeout(answer, scenario.pendingListDelayMs);
      return true;
    }
    if (session && session[2] === 'inbox' && session[3] && request.method === 'DELETE') {
      const inboxID = decodeURIComponent(session[3]);
      if (inboxPending.get(inboxID) === session[1]) {
        deletedInbox.add(inboxID);
        inboxPending.delete(inboxID);
        if (scenario.inboxCancelEvents !== false) {
          send({ id: `evt_peer_cancelled_${inboxID}`, type: 'session.inbox.cancelled', data: { sessionID: session[1], inboxID } });
        }
      }
      return reply(204, undefined);
    }
    return false;
  }, {
    /** `lateIntegrationsDelayMs`: the catalog read after them answers that late, as a busy OpenCode may. */
    integrationsUpdated() {
      for (const entry of scenario.lateIntegrations ?? []) if (!integration(entry.id)) integrations.data.push(structuredClone(entry));
      lateAdded = scenario.lateIntegrations !== undefined;
    },
    /** `lateCredentials`: the accounts another client saved, listed from the `credential.updated` or `credential.switched` OpenCode sends. */
    credentialsUpdated() {
      lateCredentials = structuredClone(scenario.lateCredentials ?? []);
    },
  });
}

/**
 * How OpenCode answers a permission or question reply (`scenario.replies`): its own event first (`echo_first`, and
 * `echo_then_ended` with the execution ending before the response too), its own
 * settlement first and then 204 or 404 (`retired_first`, `retired_404`), the execution ending or another client
 * deleting the session first (`ended_first`, `deleted_first`), a
 * dropped call after applying it (`no_response`), or a redirect to another endpoint that answers 204 (`redirect`).
 */
export function createScriptedReplyAnswer({ scenario, json, send, open, gates }) {
  return function answerReply(id, gate, sessionId, request, response, retirement) {
    const mode = scenario.replies?.[id];
    const later = (status, then) => setTimeout(() => { json(response, status); then?.(); }, 50);
    if (mode === 'redirect') {
      response.writeHead(307, { location: '/api/redirect-sink' });
      return response.end();
    }
    if (mode === 'retired_first' || mode === 'retired_404') {
      send(retirement);
      return later(mode === 'retired_404' ? 404 : 204, () => open(gate));
    }
    if (mode === 'ended_first' || mode === 'deleted_first') {
      send(mode === 'ended_first' ? { id: `evt_peer_ended_${id}`, type: 'session.execution.succeeded', data: { sessionID: sessionId } }
        : { id: `evt_peer_deleted_${id}`, type: 'session.deleted', data: { sessionID: sessionId } });
      return later(204, () => open(gate));
    }
    if (mode === 'no_response') {
      request.socket.destroy();
      return open(gate);
    }
    if (mode === 'echo_first' || mode === 'echo_then_ended') {
      const echoed = gates.after(gate);
      open(gate);
      return void echoed.then(() => {
        if (mode === 'echo_then_ended') send({ id: `evt_peer_ended_${id}`, type: 'session.execution.succeeded', data: { sessionID: sessionId } });
        later(204);
      });
    }
    json(response, 204);
    return open(gate);
  };
}

/** Resolves once the recorded event a gate holds has been sent, however far behind the replay is. */
export function createGateNotices() {
  const waiting = new Map();
  return {
    sent(gate) { for (const resolve of waiting.get(gate) ?? []) resolve(); waiting.delete(gate); },
    after: (gate) => new Promise((resolve) => waiting.set(gate, [...(waiting.get(gate) ?? []), resolve])),
  };
}

/** Executions the replay started and has not ended (`GET /api/session/active`), and inbox entries it enqueued and has not delivered or cancelled. */
export function trackNativeState(active, inboxPending, event) {
  const data = event.data ?? {};
  if (event.type === 'session.execution.started') active.add(data.sessionID);
  if (/^session\.execution\.(succeeded|failed|interrupted)$/u.test(event.type)) active.delete(data.sessionID);
  if (event.type === 'session.inbox.enqueued') inboxPending.set(data.inboxID, data.sessionID);
  if (event.type === 'session.inbox.delivered' || event.type === 'session.inbox.cancelled') inboxPending.delete(data.inboxID);
}

/** Requests OpenCode holds open: added when asked, removed when replied, cancelled or dropped by a scripted cascade. */
export function trackPendingRequest(pending, event, dropped) {
  const data = event.data ?? {};
  if (event.type === 'permission.asked' && !dropped.has(data.id)) pending.set(data.id, { kind: 'permission', id: data.id, sessionID: data.sessionID });
  if (event.type === 'form.created' && data.form && !dropped.has(data.form.id)) {
    pending.set(data.form.id, { kind: 'form', id: data.form.id, sessionID: data.form.sessionID });
  }
  if (['permission.replied', 'form.replied', 'form.cancelled'].includes(event.type)) pending.delete(data.requestID ?? data.id);
}
