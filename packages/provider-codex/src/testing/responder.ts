// ------------------------------------------------------------------------------------------------
//                responder.ts - A scripted Codex app-server that answers JSON-RPC from recordings
// ------------------------------------------------------------------------------------------------

import type {
  CodexAppServerInboundMessage,
  CodexAppServerOutboundMessage,
  CodexJsonObject,
  CodexJsonRpcId,
  CodexJsonValue,
} from '../node/protocol.js';
import {
  CODEX_API_KEY_LOGIN_COMPLETED,
  CODEX_LOGIN_CANCEL_RESULTS,
  CODEX_LOGOUT_RESULTS,
  CODEX_RECORDED_CONFIG_READ,
  CODEX_RECORDED_MODEL_LIST,
  CODEX_RECORDED_PERMISSION_PROFILE_LIST,
  CODEX_RECORDED_USER_AGENT,
  placeRecordedTurn,
  recordedTurn,
  type CodexScript,
} from './script.js';

/** Threads every process of one scripted Codex shares, so resume and fork see earlier turns. */
export interface CodexScriptState {
  turnIndex: number;
  readonly threads: Map<string, { readonly forkedFromId: string | null; turns: { id: string; status: string }[] }>;
}

export function createCodexScriptState(): CodexScriptState {
  return { turnIndex: 0, threads: new Map() };
}

function record(value: unknown): CodexJsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as CodexJsonObject : {};
}

/** One process's answers: each message the provider writes yields the messages Codex would write back. */
export function createCodexScriptResponder(script: CodexScript, state: CodexScriptState = createCodexScriptState()) {
  let apiKeyLoggedIn = false;
  let signedOut = false;
  let workingDirectory: string | undefined;
  let threadId: string | undefined;
  let waiting: { readonly id: CodexJsonRpcId; readonly after: readonly CodexAppServerInboundMessage[]; readonly turnId: string } | null = null;
  let compactions = 0;
  let logins = 0;
  const pendingLogins = new Set<string>();
  const reply = (id: CodexJsonRpcId, result: CodexJsonValue): CodexAppServerInboundMessage => ({ id, result } as CodexAppServerInboundMessage);
  const notify = (method: string, params: CodexJsonObject): CodexAppServerInboundMessage => ({ method, params } as CodexAppServerInboundMessage);
  const account = (): CodexJsonValue => {
    if (apiKeyLoggedIn) return { account: { type: 'apiKey' }, requiresOpenaiAuth: true };
    if (signedOut || script.account === 'none') return { account: null, requiresOpenaiAuth: true };
    if (script.account === 'apiKey') return { account: { type: 'apiKey' }, requiresOpenaiAuth: true };
    return { account: { type: 'chatgpt', email: null, planType: script.planType ?? 'plus' }, requiresOpenaiAuth: true };
  };
  const thread = (id: string, forkedFromId: string | null = null) => {
    if (!state.threads.has(id)) state.threads.set(id, { forkedFromId, turns: [] });
    return { id, sessionId: `session-${id}`, ...(forkedFromId ? { forkedFromId } : {}) };
  };
  const history = (id: string) => {
    const known = state.threads.get(id);
    return { thread: { ...thread(id, known?.forkedFromId ?? null), turns: known?.turns.map((turn) => ({ ...turn })) ?? [] } };
  };

  function request(id: CodexJsonRpcId, method: string, params: CodexJsonObject): readonly CodexAppServerInboundMessage[] {
    switch (method) {
      case 'initialize': return [reply(id, { userAgent: script.userAgent ?? CODEX_RECORDED_USER_AGENT })];
      case 'account/read': return [reply(id, account())];
      case 'account/login/start': {
        const loginId = `login-scripted-${++logins}`;
        if (params.type === 'chatgpt') {
          pendingLogins.add(loginId);
          return [reply(id, { type: 'chatgpt', authUrl: `https://auth.openai.com/oauth/authorize?state=${loginId}`, loginId })];
        }
        if (params.type === 'chatgptDeviceCode') {
          pendingLogins.add(loginId);
          return [reply(id, { type: 'chatgptDeviceCode', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'SCRP-1234', loginId })];
        }
        if (params.type !== 'apiKey') break;
        apiKeyLoggedIn = true;
        return [reply(id, { type: 'apiKey' }), notify('account/login/completed', CODEX_API_KEY_LOGIN_COMPLETED)];
      }
      case 'account/login/cancel': {
        const loginId = typeof params.loginId === 'string' ? params.loginId : '';
        if (!pendingLogins.delete(loginId)) return [reply(id, CODEX_LOGIN_CANCEL_RESULTS.notFound)];
        return [reply(id, CODEX_LOGIN_CANCEL_RESULTS.canceled), notify('account/login/completed', CODEX_LOGIN_CANCEL_RESULTS.completed(loginId))];
      }
      case 'account/logout': {
        signedOut = true;
        apiKeyLoggedIn = false;
        return [reply(id, CODEX_LOGOUT_RESULTS.result), notify('account/updated', CODEX_LOGOUT_RESULTS.updated)];
      }
      case 'model/list': return [reply(id, CODEX_RECORDED_MODEL_LIST as unknown as CodexJsonValue)];
      case 'configRequirements/read': return [reply(id, { requirements: null })];
      case 'config/read': return [reply(id, CODEX_RECORDED_CONFIG_READ as unknown as CodexJsonValue)];
      case 'permissionProfile/list': return [reply(id, CODEX_RECORDED_PERMISSION_PROFILE_LIST as unknown as CodexJsonValue)];
      case 'skills/extraRoots/set': return [reply(id, {})];
      case 'skills/list': {
        const cwd = Array.isArray(params.cwds) && typeof params.cwds[0] === 'string' ? params.cwds[0] : workingDirectory;
        return [reply(id, { data: [{ cwd: cwd ?? '/', skills: [], errors: [] }] })];
      }
      case 'thread/start':
      case 'thread/resume': {
        workingDirectory = typeof params.cwd === 'string' ? params.cwd : workingDirectory;
        threadId = method === 'thread/resume' && typeof params.threadId === 'string' ? params.threadId : `thread-scripted-${state.threads.size + 1}`;
        return [reply(id, { thread: thread(threadId) })];
      }
      case 'thread/read': return [reply(id, history(String(params.threadId)))];
      case 'plugin/installed': return [reply(id, { marketplaces: [], marketplaceLoadErrors: [] })];
      case 'app/installed': return [reply(id, { apps: [] })];
      case 'mcpServerStatus/list': return [reply(id, { data: [], nextCursor: null })];
      case 'turn/steer': {
        // Codex records steered input in the running turn as a user message carrying the steer's client id.
        const turnId = params.expectedTurnId ?? null;
        const item = { type: 'userMessage', id: `steer-${String(id)}`, content: params.input ?? [], clientId: params.clientUserMessageId ?? null };
        return [reply(id, { turnId }), notify('item/started', { threadId: threadId!, turnId, item }), notify('item/completed', { threadId: threadId!, turnId, item })];
      }
      case 'thread/settings/update': return [reply(id, {})];
      case 'thread/fork': {
        const source = state.threads.get(String(params.threadId));
        const anchor = source?.turns.findIndex((turn) => turn.id === params.lastTurnId) ?? -1;
        threadId = `thread-scripted-${state.threads.size + 1}`;
        workingDirectory = typeof params.cwd === 'string' ? params.cwd : workingDirectory;
        const child = thread(threadId, String(params.threadId));
        state.threads.get(threadId)!.turns = source?.turns.slice(0, anchor + 1).map((turn) => ({ ...turn })) ?? [];
        return [reply(id, { thread: child })];
      }
      case 'turn/start': return startTurn(id, params);
      case 'turn/interrupt': {
        const turnId = waiting?.turnId ?? state.threads.get(threadId ?? '')?.turns.at(-1)?.id;
        waiting = null;
        return [reply(id, {}), ...(turnId ? [settle(turnId, 'interrupted')] : [])];
      }
      case 'thread/compact/start': {
        const turnId = `turn-compact-${++compactions}`;
        const item = { type: 'contextCompaction', id: `compaction-${compactions}` };
        return [
          reply(id, {}),
          notify('turn/started', { threadId: threadId!, turn: { id: turnId, items: [], status: 'inProgress' } }),
          notify('item/started', { threadId: threadId!, turnId, item }),
          notify('item/completed', { threadId: threadId!, turnId, item }),
          notify('turn/completed', { threadId: threadId!, turn: { id: turnId, items: [], status: 'completed' } }),
        ];
      }
    }
    return [{ id, error: { code: -32601, message: `The scripted Codex does not answer ${method}.` } } as CodexAppServerInboundMessage];
  }

  function settle(turnId: string, status: string): CodexAppServerInboundMessage {
    const turns = state.threads.get(threadId!)?.turns;
    const turn = turns?.find((candidate) => candidate.id === turnId);
    if (turn) turn.status = status;
    return notify('turn/completed', { threadId: threadId!, turn: { id: turnId, items: [], status } });
  }

  function startTurn(id: CodexJsonRpcId, params: CodexJsonObject): readonly CodexAppServerInboundMessage[] {
    const turns = script.turns ?? ['native-subagent-turn'];
    const first = Array.isArray(params.input) ? record(params.input.find((part) => record(part).type === 'text')).text : undefined;
    const prompted = typeof first === 'string' && script.turnsByPrompt && Object.hasOwn(script.turnsByPrompt, first)
      ? script.turnsByPrompt[first] : undefined;
    const recorded = prompted ?? turns[state.turnIndex % turns.length];
    state.turnIndex += 1;
    if (!threadId || recorded === undefined) return [{ id, error: { code: -32600, message: 'No thread.' } } as CodexAppServerInboundMessage];
    const turn = placeRecordedTurn(recordedTurn(recorded), {
      threadId, ...(workingDirectory === undefined ? {} : { workingDirectory }),
      ...(script.imagePath === undefined ? {} : { imagePath: script.imagePath }),
    });
    const turnId = `${turn.turnId}-${state.turnIndex}`;
    const placed = JSON.parse(JSON.stringify(turn).replaceAll(JSON.stringify(turn.turnId), JSON.stringify(turnId))) as typeof turn;
    state.threads.get(threadId)?.turns.push({ id: turnId, status: 'completed' });
    if (placed.approval) waiting = { id: placed.approval.id, after: placed.afterApproval, turnId };
    return [
      reply(id, { turn: { id: turnId, items: [], status: 'inProgress' } }),
      ...placed.beforeApproval,
      ...(placed.approval ? [placed.approval] : placed.afterApproval),
    ];
  }

  return (message: CodexAppServerOutboundMessage): readonly CodexAppServerInboundMessage[] => {
    const inbound = message as { id?: CodexJsonRpcId; method?: string; params?: unknown };
    if (inbound.method !== undefined && inbound.id !== undefined) return request(inbound.id, inbound.method, record(inbound.params));
    if (inbound.method === undefined && waiting && inbound.id === waiting.id) {
      const after = waiting.after;
      waiting = null;
      return after;
    }
    return [];
  };
}
