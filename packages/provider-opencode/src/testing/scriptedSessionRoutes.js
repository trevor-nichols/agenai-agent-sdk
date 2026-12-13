// ------------------------------------------------------------------------------------------------
//                scriptedSessionRoutes.js - OpenCode 2.2.5 OpenAPI document, usage limits, sessions, fork, revert and a prompt's model resolution - Node.js
// ------------------------------------------------------------------------------------------------

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const OPENAPI = new URL('../../fixtures/v2.2.5/openapi.json', import.meta.url);
const TERMINALS = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']);

/** The installed OpenCode's own document at `/openapi.json`, without the routes a scenario withholds. */
function advertisement(scenario) {
  const document = JSON.parse(readFileSync(OPENAPI, 'utf8'));
  for (const route of scenario.unadvertised ?? []) {
    const [method, path] = route.split(' ');
    if (document.paths[path]) delete document.paths[path][method.toLowerCase()];
  }
  return document;
}

/**
 * `messages` per session id, oldest first (`{ id, type }`); a fork copies those before `before`, and the parent's agent and
 * model as it holds them (source-derived: OpenCode 2.4.3 `packages/core/src/session/projector.ts:165-179`, 2.2.5
 * `projector.ts:160-169`). A staged revert is kept on
 * the session and committed by dropping the messages from its boundary on, as OpenCode 2.2.5 does, by `revert/commit` or by
 * the next prompt; a commit or a cancel with nothing staged answers 204 and changes nothing.
 */
export function createScriptedSessionRoutes({ scenario, catalogs, json, sessions }) {
  const messages = new Map(Object.entries(scenario.messages ?? {}).map(([id, list]) => [id, [...list]]));
  let forks = 0;
  const commit = (id, session) => {
    const own = messages.get(id) ?? [];
    const boundary = own.findIndex((message) => message.id === session.revert?.messageID);
    if (session.revert && boundary >= 0) messages.set(id, own.slice(0, boundary));
    delete session.revert;
  };
  return function handle(request, url, payload, response) {
    const reply = (status, body) => { json(response, status, body); return true; };
    const located = (body) => ({ location: { directory: process.cwd() }, ...body });
    if (url.pathname === '/openapi.json' && request.method === 'GET') {
      // A busy OpenCode that never answers: the read stays open until the client gives up on it.
      if (scenario.openapi === 'held') return true;
      return scenario.openapi === false ? reply(404, undefined) : reply(200, advertisement(scenario));
    }
    if (url.pathname === '/api/experimental/usage/limits' && request.method === 'GET') {
      const limits = scenario.usageLimits;
      return limits?.status ? reply(limits.status, { _tag: 'UnauthorizedError' }) : reply(200, located({ data: limits ?? null }));
    }
    const updated = request.method === 'PATCH' ? /^\/api\/session\/([^/]+)$/u.exec(url.pathname) : null;
    if (updated) {
      const target = sessions.get(updated[1]);
      if (!target) return reply(404, { _tag: 'SessionNotFoundError' });
      if (scenario.metadataUpdates === 'ignored') return reply(204, undefined);
      if (payload?.metadata !== undefined) target.metadata = payload.metadata;
      return reply(200, located({ data: { ...catalogs.sessionCreated.data, id: updated[1], metadata: target.metadata } }));
    }
    const prompted = request.method === 'POST' ? /^\/api\/session\/([^/]+)\/prompt$/u.exec(url.pathname) : null;
    if (prompted) {
      const target = sessions.get(prompted[1]);
      if (target?.revert) commit(prompted[1], target);
      return false;
    }
    const match = /^\/api\/session\/([^/]+)\/(fork|message|revert)(?:\/(stage|commit))?$/u.exec(url.pathname);
    if (!match) return false;
    const [, id, route, step] = match;
    const session = sessions.get(id);
    if (!session) return reply(404, { _tag: 'SessionNotFoundError' });
    const own = messages.get(id) ?? [];
    if (route === 'message' && request.method === 'GET') {
      const type = url.searchParams.get('type');
      const listed = own.filter((message) => !type || message.type === type);
      return reply(200, { data: url.searchParams.get('order') === 'desc' ? [...listed].reverse() : listed, cursor: { previous: null, next: null } });
    }
    if (route === 'fork' && request.method === 'POST') {
      const forked = scenario.forkSessionId ?? `ses_scriptedfork${String(++forks).padStart(4, '0')}`;
      const boundary = payload?.before ? own.findIndex((message) => message.id === payload.before) : -1;
      messages.set(forked, boundary >= 0 ? own.slice(0, boundary) : [...own]);
      sessions.set(forked, { id: forked, ...(session.agent === undefined ? {} : { agent: session.agent }),
        ...(session.model === undefined ? {} : { model: session.model }) });
      return reply(200, located({ data: { ...catalogs.sessionCreated.data, id: forked,
        fork: { sessionID: id, ...(payload?.before ? { boundary: { type: 'before', messageID: payload.before } } : {}) } } }));
    }
    if (route === 'revert' && step === 'stage' && request.method === 'POST') {
      session.revert = { messageID: payload?.messageID, files: [] };
      return reply(200, located({ data: session.revert }));
    }
    if (route === 'revert' && step === 'commit' && request.method === 'POST') {
      commit(id, session);
      return reply(204, undefined);
    }
    if (route === 'revert' && !step && request.method === 'DELETE') {
      delete session.revert;
      return reply(204, undefined);
    }
    return false;
  };
}

/**
 * `resolveVariants`: a concrete variant the stored model's row lacks fails the prompt's execution once OpenCode has
 * delivered it; no variant, or `default`, applies none and passes (source-derived: OpenCode 2.4.3
 * `packages/core/src/model-resolver.ts:166-179` `withVariant`, the same rule at 2.2.5 `model-resolver.ts:160-173`;
 * `VariantUnavailableError`'s message at 2.4.3 `model-resolver.ts:26-36`, mapped to `provider.no-route` by
 * `session/to-session-error.ts:102-110`). The failure's envelope (`session.inbox.delivered`, then
 * `session.execution.failed { error: { type, message } }`) is recorded (`fixtures/v2.2.5/execution-failures.json`); a
 * model with no row resolves as the replay has it.
 *
 * `modelChanges` (injected): each time the test arms one (`opencode-peer/model-change.armed`), the next `GET /api/model`
 * lists that change's rows from then on, the prompt's check reading them too.
 */
export function createScriptedResolution({ scenario, catalogs, root, record }) {
  const armed = join(root, 'model-change.armed');
  let changes = 0;
  const rows = () => [...catalogs.models.data, ...(catalogs.defaultModel?.data ? [catalogs.defaultModel.data] : [])];

  function unresolved(model) {
    if (!scenario.resolveVariants || typeof model?.variant !== 'string' || model.variant === 'default') return undefined;
    const row = rows().find((entry) => entry?.providerID === model.providerID && entry?.id === model.id);
    if (!Array.isArray(row?.variants) || row.variants.some((variant) => variant?.id === model.variant)) return undefined;
    return `Variant unavailable for ${model.providerID}/${model.id}: ${model.variant}`;
  }

  return Object.freeze({
    /** Before a `GET /api/model` answer: an armed change takes effect, and the read is logged after it. */
    modelsRead() {
      if (!scenario.modelChanges) return;
      const change = scenario.modelChanges[changes];
      if (change && existsSync(armed)) {
        rmSync(armed);
        changes += 1;
        catalogs.models.data = structuredClone(change.models);
      }
      record({ kind: 'models-read', changes });
    },
    /**
     * The prompt's segment of the replay (from its `prompt`-gated enqueue to its execution's end) becomes OpenCode's
     * failure when the session's stored variant does not resolve: its entry is still admitted and delivered.
     */
    prompted(recorded, cursor, sessionID, model, enqueued) {
      const message = unresolved(model);
      if (!message) return;
      const inboxID = enqueued?.data.inboxID ?? 'msg_peer_prompt';
      const failure = [{ event: { type: 'session.execution.started', data: { sessionID } } },
        { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID } } },
        { event: { type: 'session.execution.failed', data: { sessionID, error: { type: 'provider.no-route', message } } } }];
      const start = recorded.findIndex((entry, index) => index >= cursor && entry.event === enqueued);
      if (start < 0) {
        recorded.splice(cursor, 0, { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { sessionID, inboxID, item: { type: 'user' } } } },
          ...failure);
        return;
      }
      const end = recorded.findIndex((entry, index) => index > start && TERMINALS.has(entry.event?.type) && entry.event.data?.sessionID === sessionID);
      recorded.splice(start + 1, (end < 0 ? recorded.length : end + 1) - start - 1, ...failure);
    },
  });
}
