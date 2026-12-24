// ------------------------------------------------------------------------------------------------
//                session.ts - Device sign-in and single-use Codex guest operations
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { codexHome, fields, identifier, requireGuest, userCodePattern, verificationUrl, waitFor, workspace } from './contract.js';
import type { Fields, GuestMessage, Purpose } from './contract.js';
import { loginFailure, type NativeChannel } from './transport.js';

interface GuestOperation {
  readonly purpose: Purpose;
  readonly server: NativeChannel;
  readonly verifyStore: (state: 'empty' | 'ready') => Promise<void>;
  readonly emit: (message: GuestMessage) => void;
  readonly decision: (offer: () => void) => Promise<void>;
}

async function readIdentity(server: NativeChannel, refreshToken = false): Promise<string | null> {
  const result = await server.call('account/read', { refreshToken });
  requireGuest(result.requiresOpenaiAuth === true, 'unavailable');
  if (result.account === null) {
    requireGuest(result.userId == null && result.workspaceRouting == null, 'unavailable');
    return null;
  }
  requireGuest(fields(result.account, 'unavailable').type === 'chatgpt', 'identity_mismatch');
  const user = identifier(result.userId, 'unavailable');
  const account = identifier(fields(result.workspaceRouting, 'unavailable').chatgptAccountId, 'unavailable');
  const hash = createHash('sha256').update(JSON.stringify(['codex', 'chatgpt', user, account]));
  return 'sha256:' + hash.digest('hex');
}

async function login({ server, emit, verifyStore }: GuestOperation) {
  requireGuest(await readIdentity(server) === null, 'identity_mismatch');
  await verifyStore('empty');
  const completion = Promise.withResolvers<Fields>();
  let seen = false;
  server.observe((method, params) => {
    requireGuest(method === 'account/login/completed' && !seen);
    seen = true;
    completion.resolve(params);
  });
  const result = await server.call('account/login/start', { type: 'chatgptDeviceCode' });
  const { userCode } = result;
  requireGuest(result.type === 'chatgptDeviceCode' && result.verificationUrl === verificationUrl
    && typeof userCode === 'string' && userCodePattern.test(userCode), 'unavailable');
  const loginId = identifier(result.loginId);
  server.signal.throwIfAborted();
  emit({ kind: 'challenge', verificationUrl, userCode });
  const finished = await waitFor(server.signal, completion.promise);
  server.observe();
  requireGuest(finished.loginId === loginId);
  if (finished.success !== true || finished.error !== null) throw loginFailure(finished.error);
}

const prompt = 'Reply with exactly OK. Do not use tools or modify any files.';

async function smokeTurn(server: NativeChannel, threadId: string) {
  // Some native notifications can arrive in the same read as the turn/start receipt.
  const completion = Promise.withResolvers<void>();
  let turnId: string | undefined;
  let finished = false;
  let reply: string | undefined;
  function bindTurn(id: unknown) {
    turnId ??= identifier(id);
    requireGuest(turnId === id);
  }
  function item(value: unknown, completed: boolean) {
    const entry = fields(value);
    if (entry.type === 'userMessage' || entry.type === 'reasoning') return;
    requireGuest(entry.type === 'agentMessage');
    if (completed) {
      requireGuest((entry.phase === 'final_answer' || entry.phase === null) && entry.text === 'OK');
      reply ??= identifier(entry.id);
      requireGuest(entry.id === reply);
    }
  }
  function turn(value: unknown, completed: boolean) {
    const data = fields(value);
    bindTurn(data.id);
    requireGuest(data.status === (completed ? 'completed' : 'inProgress') && data.error === null && Array.isArray(data.items));
    for (const entry of data.items) item(entry, completed);
  }
  server.observe((method, params) => {
    requireGuest(!finished && params.threadId === threadId);
    if (method === 'item/started' || method === 'item/completed') {
      bindTurn(params.turnId);
      item(params.item, method === 'item/completed');
    } else {
      requireGuest(method === 'turn/started' || method === 'turn/completed');
      finished = method === 'turn/completed';
      turn(params.turn, finished);
      if (finished) {
        requireGuest(reply);
        completion.resolve();
      }
    }
  });
  const result = await server.call('turn/start', {
    threadId, input: [{ type: 'text', text: prompt, text_elements: [] }],
  });
  turn(result.turn, false);
  await waitFor(server.signal, completion.promise);
  server.observe();
}

export async function runOperation(operation: GuestOperation): Promise<void> {
  const { server, purpose, verifyStore, emit, decision } = operation;
  const native = await server.call('initialize', {
    clientInfo: { name: 'agen_ai_provider_codex_guest', title: 'AgenAI Agents SDK', version: '1.0.0' },
    capabilities: { experimentalApi: true, requiredHumanApproval: true },
  });
  requireGuest(native.codexHome === codexHome && native.platformOs === 'linux'
    && typeof native.userAgent === 'string' && native.userAgent.length > 0, 'unavailable');
  server.initialized();
  if (purpose === 'login') await login(operation);
  const binding = await readIdentity(server);
  requireGuest(binding, 'sign_in_required');
  await verifyStore('ready');
  await decision(() => emit({ kind: 'identity', binding }));

  async function confirm(refresh = false) {
    const identity = await readIdentity(server, refresh);
    requireGuest(identity, 'sign_in_required');
    requireGuest(identity === binding, 'identity_mismatch');
    await verifyStore('ready');
  }
  await confirm();
  switch (purpose) {
    case 'login': return;
    case 'verify':
      await confirm(true);
      await confirm();
      return;
    case 'logout': {
      const result = await server.call('account/logout');
      requireGuest(!Object.keys(result).length && await readIdentity(server) === null);
      return;
    }
    case 'work': {
      const opened = await server.call('thread/start', { cwd: workspace, ephemeral: true });
      requireGuest(opened.cwd === workspace && opened.modelProvider === 'openai', 'unavailable');
      const threadId = identifier(fields(opened.thread).id);
      await confirm();
      await smokeTurn(server, threadId);
      await confirm();
    }
  }
}
